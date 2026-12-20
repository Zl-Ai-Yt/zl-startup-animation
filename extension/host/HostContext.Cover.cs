// Cover lifecycle: instant cover, window tracking, dark confirmation, window-bounds memory.
// Part of the native launcher (startup-host.exe); build with extension\host\build.cmd.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Globalization;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Xml;
using Microsoft.Win32.SafeHandles;

namespace ZLPreludeWindows {
    sealed partial class HostContext {
        // ---- Cover lifecycle (UI thread) -------------------------------------------------

        LaunchPlacement launchPlacement;
        long alignmentWaitSince;

        void DragCover(Native.Rect origin, System.Drawing.Point press, System.Drawing.Point cursor) {
            if (cover == null) return;
            if (launchPlacement == null) launchPlacement = new LaunchPlacement(origin, false);
            IntPtr window = launchPlacement.Maximized && targetWindow != IntPtr.Zero && IsCandidate(targetWindow, true) ? targetWindow : IntPtr.Zero;
            launchPlacement.Drag(origin, press, cursor, window);
            cover.Place(launchPlacement.Bounds, true);
        }

        // Runs on the UI thread just before ChatGPT is activated: the window the user launched
        // from may keep the cover in front while ChatGPT starts.
        void PrepareLaunchCover() {
            if (launchForeground == IntPtr.Zero) launchForeground = Native.GetForegroundWindow();
            // Use remembered bounds on the very first paint, before activating ChatGPT.
            if (cover == null || releaseCover || !options.Cover || cover.Visible) return;
            Native.Rect rect; bool maximized; float scale;
            if (!ReadWindowBounds(out rect, out maximized, out scale)) return;
            cover.LogoScale = scale;
            if (!cover.Place(rect, !maximized)) return;
            launchPlacement = new LaunchPlacement(rect, maximized);
            cover.Show();
            if (coverShownAt == 0) { coverShownAt = Math.Max(1, Now()); Mark("coverShownMs"); }
            Mark("coverPrelaunchShownMs");
        }

        static float WindowScale(IntPtr window) {
            try { uint dpi = Native.GetDpiForWindow(window); if (dpi >= 72 && dpi <= 960) return dpi / 96f; } catch (EntryPointNotFoundException) { }
            return 1;
        }

        bool ReadWindowBounds(out Native.Rect rect, out bool maximized, out float scale) {
            rect = new Native.Rect(); maximized = false; scale = 1;
            try {
                if (runtimeDirectory == null) return false;
                string path = Path.Combine(runtimeDirectory, "window-bounds.json");
                if (!File.Exists(path) || new FileInfo(path).Length > 4096) return false;
                var values = Json.Parse(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                if (values == null || GetInt(values, "version") != 1) return false;
                rect.Left = GetInt(values, "left"); rect.Top = GetInt(values, "top"); rect.Right = GetInt(values, "right"); rect.Bottom = GetInt(values, "bottom");
                object zoomed; maximized = values.TryGetValue("maximized", out zoomed) && zoomed is bool && (bool)zoomed;
                int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
                if (width < 320 || height < 240 || width > 16384 || height > 16384) return false;
                // Never show the cover on a monitor that is no longer connected.
                if (Native.MonitorFromRect(ref rect, 0) == IntPtr.Zero) return false;
                int dpi = GetInt(values, "dpi");
                uint dpiX, dpiY;
                IntPtr monitor = Native.MonitorFromRect(ref rect, 2);
                if (maximized) {
                    var info = new Native.MonitorInfo { Size = Marshal.SizeOf(typeof(Native.MonitorInfo)) };
                    if (Native.GetMonitorInfo(monitor, ref info) &&
                        (Math.Abs(rect.Left - info.Work.Left) > 32 || Math.Abs(rect.Top - info.Work.Top) > 32 ||
                         Math.Abs(rect.Right - info.Work.Right) > 32 || Math.Abs(rect.Bottom - info.Work.Bottom) > 32)) rect = info.Work;
                }
                try { if (monitor != IntPtr.Zero && Native.GetDpiForMonitor(monitor, 0, out dpiX, out dpiY) == 0 && dpiX >= 72) dpi = (int)dpiX; } catch (DllNotFoundException) { } catch (EntryPointNotFoundException) { }
                scale = dpi >= 72 && dpi <= 960 ? dpi / 96f : 1;
                return true;
            } catch (Exception) { return false; }
        }

        // UI thread only. The renderer never supplies coordinates or a handle.
        bool PlacementTarget(IntPtr window) {
            return coverRevealed && !workerDone && !options.CoverTest && launchPid > 0 &&
                window != IntPtr.Zero && window == targetWindow && Native.GetForegroundWindow() == window &&
                IsCandidate(window, true);
        }

        void CancelPlacement() {
            movingWindow = pendingWindowSave = IntPtr.Zero;
            placementSerial = placementSerial == int.MaxValue ? 1 : placementSerial + 1;
        }

        void RequestPlacement(IntPtr window, string stage) {
            if (stage != "begin") {
                if (!Native.FrameBounds(window, out pendingFrame)) return;
                pendingWindowSave = window;
            }
            var probe = new Dictionary<string, object> { { "stage", stage }, { "serial", placementSerial } };
            ThreadPool.QueueUserWorkItem(_ => PushEvent("bounds-probe", probe));
        }

        void OnMove(uint type, IntPtr window) {
            if (type == MoveStart) {
                CancelPlacement();
                if (!PlacementTarget(window)) return;
                movingWindow = window;
                RequestPlacement(window, "begin");
            } else if (window == movingWindow) {
                movingWindow = IntPtr.Zero;
                if (PlacementTarget(window)) RequestPlacement(window, "end");
            }
        }

        void ConfirmPlacement(int serial) {
            if (serial != placementSerial || pendingWindowSave == IntPtr.Zero) return;
            IntPtr window = pendingWindowSave;
            CancelPlacement();
            if (PlacementTarget(window)) RecordWindowBounds(window);
        }

        void RecordWindowBounds(IntPtr window) {
            try {
                if (runtimeDirectory == null || window == IntPtr.Zero || !Native.IsWindow(window) || !Native.IsWindowVisible(window) || Native.IsIconic(window)) return;
                Native.Rect rect;
                if (!Native.FrameBounds(window, out rect) || !rect.Equals(pendingFrame) ||
                    rect.Right - rect.Left < 320 || rect.Bottom - rect.Top < 240) return;
                var values = new Dictionary<string, object>();
                values.Add("version", 1); values.Add("left", rect.Left); values.Add("top", rect.Top); values.Add("right", rect.Right); values.Add("bottom", rect.Bottom);
                values.Add("maximized", Native.IsZoomed(window)); values.Add("dpi", (int)Math.Round(WindowScale(window) * 96));
                string record = Json.Write(values);
                if (record == lastBoundsRecord) return;
                string path = Path.Combine(runtimeDirectory, "window-bounds.json"), temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                File.WriteAllText(temporary, record, new UTF8Encoding(false));
                if (File.Exists(path)) File.Replace(temporary, path, null); else File.Move(temporary, path);
                lastBoundsRecord = record;
                haveBounds = true;
            } catch (Exception) { }
        }

        void InstallHooks(int pid) {
            if (processHook != IntPtr.Zero) return;
            const uint flags = 0x0002; // WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
            processHook = Native.SetWinEventHook(EventCreate, EventHide, IntPtr.Zero, windowEvents, (uint)pid, 0, flags);
            moveHook = Native.SetWinEventHook(MoveStart, MoveEnd, IntPtr.Zero, windowEvents, (uint)pid, 0, flags);
            if (moveHook == IntPtr.Zero) Trace("move hook unavailable");
            if (cover != null && !releaseCover) {
                locationHook = Native.SetWinEventHook(EventLocation, EventLocation, IntPtr.Zero, windowEvents, (uint)pid, 0, flags);
                TrackTargetWindow();
            }
        }

        void Unhook() {
            CancelPlacement();
            if (moveHook != IntPtr.Zero) { Native.UnhookWinEvent(moveHook); moveHook = IntPtr.Zero; }
            if (locationHook != IntPtr.Zero) { Native.UnhookWinEvent(locationHook); locationHook = IntPtr.Zero; }
            if (processHook != IntPtr.Zero) { Native.UnhookWinEvent(processHook); processHook = IntPtr.Zero; }
        }

        void OnWindowEvent(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint thread, uint time) {
            if (objectId != 0 || childId != 0 || window == IntPtr.Zero) return;
            try {
                if (eventType == MoveStart || eventType == MoveEnd) { OnMove(eventType, window); return; }
                if ((eventType == EventHide || eventType == EventDestroy) &&
                    (window == movingWindow || window == pendingWindowSave)) CancelPlacement();
                if (eventType == EventLocation) { if (window == targetWindow && cover != null && (!releaseCover || NormalHandoff)) TrackTargetWindow(); return; }
                if (window == previousTarget && (eventType == EventHide || eventType == EventDestroy)) {
                    // The window the new target replaced has gone: its fade starts now.
                    Trace("previous target " + (eventType == EventDestroy ? "destroyed" : "hidden"));
                    targetChangedAt = Math.Max(1, Now());
                    previousTarget = IntPtr.Zero;
                    return;
                }
                if (window == targetWindow && (eventType == EventHide || eventType == EventDestroy)) {
                    Trace(eventType == EventDestroy ? "target destroyed" : "target hidden");
                    // Keep the cover: this is usually ChatGPT replacing its main window, and
                    // the replacement shows a frame later. TrackTargetWindow moves the cover
                    // onto it, or hides the cover if no window returns (TargetMissingGraceMs).
                    targetChangedAt = Math.Max(1, Now());
                    if (eventType == EventDestroy) targetWindow = IntPtr.Zero;
                    return;
                }
                if (eventType == EventCreate) {
                    if (!targetCreatedMarked && IsCandidate(window, false)) {
                        var name = new StringBuilder(32);
                        Native.GetClassName(window, name, name.Capacity);
                        // The window is still at a default place here (measured: it gets its
                        // real bounds a few milliseconds later); TrackPendingWindow picks it up.
                        if (name.ToString() == "Chrome_WidgetWin_1") { targetCreatedMarked = true; Mark("targetWindowCreatedMs"); }
                    }
                    return;
                }
                if (eventType != EventShow) return;
                // The window being shown becomes the target when there is none on screen, or
                // when it is at least as large as the current one: at the startup swap the new
                // main window shows before the old one hides, and a small window of the app
                // that happened to show first must not keep the cover to itself.
                if (window != targetWindow && IsCandidate(window, true) &&
                    (targetWindow == IntPtr.Zero || !Native.IsWindowVisible(targetWindow) || Area(window) * 10 >= Area(targetWindow) * 9)) {
                    CancelPlacement();
                    previousTarget = targetWindow != IntPtr.Zero && Native.IsWindowVisible(targetWindow) ? targetWindow : IntPtr.Zero;
                    targetWindow = window; Trace("target adopted 0x" + window.ToString("x") + " " + Describe(window));
                }
                if (window != targetWindow) return;
                // A hidden window can also be shown again with the same handle.
                if (targetShownAt != 0) targetChangedAt = Math.Max(1, Now());
                Trace("target shown");
                if (cover != null && (!releaseCover || NormalHandoff)) TrackTargetWindow(); else MarkShown(window);
            } catch (Exception error) { lock (gate) timings["windowEventError"] = error.Message; }
        }

        bool IsCandidate(IntPtr window, bool requireVisible) {
            uint pid;
            Native.GetWindowThreadProcessId(window, out pid);
            if (pid != (uint)launchPid || Native.GetWindow(window, 4) != IntPtr.Zero ||
                (Native.GetWindowLongPtr(window, -16).ToInt64() & 0x40000000) != 0) return false;
            var name = new StringBuilder(128);
            Native.GetClassName(window, name, name.Capacity);
            if (!name.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal)) return false;
            if (!requireVisible) return true;
            Native.Rect rect;
            if (!Native.IsWindowVisible(window) || Native.IsIconic(window) || !Native.GetWindowRect(window, out rect)) return false;
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            // The cover belongs to ChatGPT's main window: a captioned or resizable application
            // window. Splash boxes, toasts, tray panels and other small windows of the same
            // process are left alone (covering one put a small black box with the mark where
            // it stood, while the real window then appeared uncovered). A large window without
            // those styles still counts, in case a later ChatGPT changes its frame.
            if (MainStyle(window)) return width >= 320 && height >= 240;
            NoteOtherWindow(window);
            return width >= 800 && height >= 500 && !ToolStyle(window);
        }

        const long StyleCaption = 0x00C00000, StyleThickFrame = 0x00040000, ExtendedToolWindow = 0x80, ExtendedAppWindow = 0x40000;
        static bool ToolStyle(IntPtr window) { return (Native.GetWindowLongPtr(window, -20).ToInt64() & ExtendedToolWindow) != 0; }
        static bool MainStyle(IntPtr window) {
            long style = Native.GetWindowLongPtr(window, -16).ToInt64(), extended = Native.GetWindowLongPtr(window, -20).ToInt64();
            if ((extended & ExtendedToolWindow) != 0) return false;
            return (style & StyleCaption) == StyleCaption || (style & StyleThickFrame) != 0 || (extended & ExtendedAppWindow) != 0;
        }
        static long Area(IntPtr window) {
            Native.Rect rect;
            return window != IntPtr.Zero && Native.GetWindowRect(window, out rect) ? (long)(rect.Right - rect.Left) * (rect.Bottom - rect.Top) : 0;
        }
        static string Describe(IntPtr window) {
            Native.Rect rect;
            if (!Native.GetWindowRect(window, out rect)) return "";
            return (rect.Right - rect.Left) + "x" + (rect.Bottom - rect.Top) + " at " + rect.Left + "," + rect.Top
                + " style " + (Native.GetWindowLongPtr(window, -16).ToInt64() & 0xffffffffL).ToString("x8") + " ex " + (Native.GetWindowLongPtr(window, -20).ToInt64() & 0xffffffffL).ToString("x8");
        }
        // Diagnostics: a visible window of the app that is not treated as its main window.
        readonly HashSet<IntPtr> otherWindows = new HashSet<IntPtr>();
        void NoteOtherWindow(IntPtr window) { if (otherWindows.Count < 8 && otherWindows.Add(window)) Trace("other window 0x" + window.ToString("x") + " " + Describe(window)); }

        IntPtr FindTargetWindow() {
            IntPtr found = IntPtr.Zero; long largest = 0;
            Native.EnumWindows((window, data) => {
                if (!IsCandidate(window, true)) return true;
                long area = Area(window);
                if (area > largest) { found = window; largest = area; }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        // The application positions its hidden main window before showing it.
        // Confirm the final styles and the same bounds twice, then paint the cover
        // in those bounds so the first visible frame already has the opening mark.
        IntPtr pendingWindow, previousTarget;
        Native.Rect pendingRect;
        long pendingSince, lastTargetScan;
        IntPtr FindPendingWindow(out Native.Rect rect) {
            IntPtr found = IntPtr.Zero; long largest = 0; var bounds = new Native.Rect();
            Native.EnumWindows((window, data) => {
                uint pid;
                Native.GetWindowThreadProcessId(window, out pid);
                if (pid != (uint)launchPid || Native.IsWindowVisible(window) || Native.GetWindow(window, 4) != IntPtr.Zero) return true;
                var name = new StringBuilder(32);
                Native.GetClassName(window, name, name.Capacity);
                if (name.ToString() != "Chrome_WidgetWin_1") return true;
                long style = Native.GetWindowLongPtr(window, -16).ToInt64(), extended = Native.GetWindowLongPtr(window, -20).ToInt64();
                // The state just before it is shown: captioned application window, not a tool window.
                if ((style & StyleCaption) != StyleCaption || (extended & ExtendedAppWindow) == 0 || (extended & ExtendedToolWindow) != 0) return true;
                Native.Rect candidate;
                if (!Native.GetWindowRect(window, out candidate)) return true;
                long width = candidate.Right - candidate.Left, height = candidate.Bottom - candidate.Top;
                if (width < 320 || height < 240 || width > 16384 || height > 16384 || width * height <= largest) return true;
                found = window; largest = width * height; bounds = candidate;
                return true;
            }, IntPtr.Zero);
            rect = bounds;
            return found;
        }

        // No window of ChatGPT is on screen (yet, or between two main windows): put the cover
        // where the next one is about to appear.
        void TrackPendingWindow() {
            Native.Rect rect;
            IntPtr window = FindPendingWindow(out rect);
            if (window == IntPtr.Zero) { pendingWindow = IntPtr.Zero; return; }
            if (launchPlacement != null) {
                launchPlacement.MatchWindow(window);
                return;
            }
            long now = Math.Max(1, Now());
            bool same = window == pendingWindow && rect.Left == pendingRect.Left && rect.Top == pendingRect.Top && rect.Right == pendingRect.Right && rect.Bottom == pendingRect.Bottom;
            if (!same) { pendingWindow = window; pendingRect = rect; pendingSince = now; return; }
            if (now - pendingSince < 24 || Native.MonitorFromRect(ref rect, 0) == IntPtr.Zero || !ForegroundAllowsCover()) return;
            cover.LogoScale = WindowScale(window);
            if (!cover.Place(rect, !Native.IsZoomed(window))) return;
            launchPlacement = new LaunchPlacement(rect, Native.IsZoomed(window));
            if (!cover.Visible) {
                cover.Show();
                Trace("cover shown ahead of 0x" + window.ToString("x") + " " + Describe(window));
                Mark("coverAheadMs");
                if (coverShownAt == 0) { coverShownAt = Math.Max(1, Now()); Mark("coverShownMs"); }
            }
        }

        void MarkShown(IntPtr window) {
            if (targetShownAt != 0) return;
            targetShownAt = Math.Max(1, Now()); Mark("targetWindowObservedMs");
            if (!options.Cover) ReleaseStartupLock(); // without a cover, startup ends here
            if (!options.Cover || coverRevealed) MarkRevealed();
        }

        // During startup the cover belongs to this launch: it stays while the window the user
        // launched from, the shell, this launcher or ChatGPT is in front, and steps aside when
        // the user switches to another application.
        bool ForegroundAllowsCover() {
            IntPtr foreground = Native.GetForegroundWindow();
            if (foreground == IntPtr.Zero || foreground == launchForeground) return true;
            uint pid;
            Native.GetWindowThreadProcessId(foreground, out pid);
            if ((launchPid > 0 && pid == (uint)launchPid) || pid == OwnProcess) return true;
            var name = new StringBuilder(64);
            Native.GetClassName(foreground, name, name.Capacity);
            switch (name.ToString()) {
                case "Progman": case "WorkerW": case "Shell_TrayWnd": case "Shell_SecondaryTrayWnd": case "CabinetWClass":
                case "Windows.UI.Core.CoreWindow": case "XamlExplorerHostIslandWindow": case "NotifyIconOverflowWindow":
                case "TopLevelWindowForOverflowXamlIsland": return true;
                default: return false;
            }
        }

        void CoverBlocked(string reason) { if (coverShownAt == 0) lock (gate) timings["coverBlockedBy"] = reason; }

        void TrackTargetWindow() {
            if (cover == null || (releaseCover && !NormalHandoff)) return;
            if (launchedProcess == null || launchedProcess.HasExited) { if (!TargetHandedOff()) RequestRelease("target-exited"); return; }
            if (targetWindow == IntPtr.Zero || !IsCandidate(targetWindow, true)) {
                IntPtr found = FindTargetWindow();
                if (found == IntPtr.Zero) {
                    if (targetWindow != IntPtr.Zero && Native.IsIconic(targetWindow)) { cover.Hide(); return; }
                    // Before ChatGPT's first window the cover waits at the remembered bounds, or
                    // goes up where the hidden window is about to show (TrackPendingWindow);
                    // a window that has been shown and does not come back ends the cover.
                    TrackPendingWindow();
                    if (targetShownAt != 0 && targetMissingSince == 0) targetMissingSince = Math.Max(1, Now());
                    bool gone = targetMissingSince != 0 && Now() - targetMissingSince > TargetMissingGraceMs;
                    if (cover.Visible && (!ForegroundAllowsCover() || gone)) { cover.Hide(); Trace(gone ? "cover hidden: window gone" : "cover hidden: foreground"); }
                    return;
                }
                if (found != targetWindow) {
                    Trace("target found 0x" + found.ToString("x"));
                    if (targetWindow != IntPtr.Zero || targetShownAt != 0) targetChangedAt = Math.Max(1, Now());
                }
                targetWindow = found;
            } else if (Now() - lastTargetScan >= 48) {
                // The target is on screen. Should a clearly larger main window of the app be
                // there as well (its show event missed or still on its way), follow that one.
                lastTargetScan = Now();
                if (launchPlacement != null) TrackPendingWindow();
                IntPtr best = FindTargetWindow();
                if (best != IntPtr.Zero && best != targetWindow && Area(best) > Area(targetWindow) * 5 / 4) {
                    Trace("target replaced by 0x" + best.ToString("x") + " " + Describe(best));
                    targetChangedAt = Math.Max(1, Now());
                    previousTarget = targetWindow;
                    targetWindow = best;
                }
            }
            pendingWindow = IntPtr.Zero;
            targetMissingSince = 0;
            MarkShown(targetWindow);
            if (releaseRequested) StartDarkConfirmation();
            Native.Rect rect;
            if (Native.IsIconic(targetWindow) || !Native.FrameBounds(targetWindow, out rect)) { CoverBlocked("window-bounds"); if (cover.Visible) Trace("cover hidden: window bounds"); cover.Hide(); return; }
            if (!ForegroundAllowsCover()) { CoverBlocked("foreground"); if (cover.Visible) Trace("cover hidden: foreground"); cover.Hide(); return; }
            if (launchPlacement == null) launchPlacement = new LaunchPlacement(rect, Native.IsZoomed(targetWindow));
            if (previousTarget != IntPtr.Zero && IsCandidate(previousTarget, true)) launchPlacement.MatchWindow(previousTarget);
            launchPlacement.MatchWindow(targetWindow);
            cover.LogoScale = WindowScale(cover.Visible ? cover.Handle : targetWindow);
            if (!cover.Place(launchPlacement.Bounds, !launchPlacement.Maximized)) { CoverBlocked("placement"); return; }
            if (!cover.Visible) {
                cover.Show();
                Trace("cover shown");
                if (coverShownAt == 0) { coverShownAt = Math.Max(1, Now()); Mark("coverShownMs"); }
            }
        }

        // PrintWindow can already see a complete page while DWM is still scaling or
        // fading in the first window. Count from its first show, not process startup.
        bool WindowSettled(long now) {
            return targetShownAt > 0 && now - targetShownAt >= FirstWindowSettleMs &&
                (targetChangedAt == 0 || now - targetChangedAt >= WindowSettleMs);
        }

        long ConfirmationDeadline() {
            return Math.Max(Math.Max(targetShownAt, targetChangedAt), Interlocked.Read(ref releaseRequestedAt)) + 1500;
        }

        // The page can report ready long before its first visible frame. Require two
        // black samples across a composition, on the same window at the same bounds.
        void StartDarkConfirmation() {
            if (confirming || releaseCover || cover == null || cover.Pressed || targetWindow == IntPtr.Zero || !WindowSettled(Now())) return;
            confirming = true;
            IntPtr window = targetWindow;
            long changedAt = targetChangedAt, deadline = ConfirmationDeadline();
            ThreadPool.QueueUserWorkItem(state => {
                bool fineTimer = Native.timeBeginPeriod(1) == 0;
                var sampler = new WindowSampler();
                bool lastDark = false, confirmed = false;
                Native.Rect lastRect = new Native.Rect();
                try {
                    while (!releaseCover && !workerDone && changedAt == Interlocked.Read(ref targetChangedAt)) {
                        Native.Rect rect;
                        Interlocked.Increment(ref confirmAttempts);
                        bool dark = sampler.IsDark(window, out rect);
                        confirmed = dark && lastDark && rect.Equals(lastRect);
                        lastDark = dark;
                        lastRect = rect;
                        if (confirmed || Now() >= deadline) break;
                        if (Native.DwmFlush() != 0) Thread.Sleep(16);
                    }
                } finally {
                    sampler.Dispose();
                    if (fineTimer) Native.timeEndPeriod(1);
                }
                if (releaseCover || workerDone) return;
                ui.Post(_ => {
                    confirming = false;
                    FinishDarkConfirmation(window, changedAt, lastRect, confirmed);
                }, null);
            });
        }

        void FinishDarkConfirmation(IntPtr window, long changedAt, Native.Rect sampled, bool confirmed) {
            // WinEvents and mouse input may have been queued while PrintWindow ran.
            if (releaseCover || workerDone || cover == null || cover.Pressed ||
                window != targetWindow || changedAt != targetChangedAt || !WindowSettled(Now())) return;
            Native.Rect current;
            if (confirmed && (!IsCandidate(window, true) || !Native.GetWindowRect(window, out current) || !current.Equals(sampled))) return;
            Mark(confirmed ? "coverConfirmedDarkMs" : "coverConfirmTimeoutMs");
            RequestRelease(confirmed ? "content-dark" : "confirm-timeout");
            ReleaseCoverNow();
        }

        // Once fading, the cover is click-through. Release follows the last fade frame.
        CoverWindow fadingCover;
        const int CoverFadeMs = 160;
        bool NormalHandoff {
            get { return releaseReason == "content-dark" || releaseReason == "confirm-timeout" ||
                releaseReason == "shown-timeout" || releaseReason == "hold-timeout"; }
        }
        void ReleaseCoverNow() {
            if (cover == null) return;
            if (NormalHandoff && !workerDone && cover.Visible && launchPlacement != null) {
                // Finish the gesture on the same HWND. The next tick checks that the
                // desktop window has actually processed the last asynchronous move.
                if (cover.Pressed) { alignmentWaitSince = 0; return; }
                if (!WindowSettled(Now())) return;
                if (targetWindow == IntPtr.Zero || !IsCandidate(targetWindow, true) || !launchPlacement.MatchWindow(targetWindow)) {
                    if (alignmentWaitSince == 0) alignmentWaitSince = Math.Max(1, Now());
                    if (Now() - alignmentWaitSince < WindowSettleMs) return;
                }
            }
            // Keep the page on its static mark until the last native frame is gone.
            // Timeouts also blend if the foreground target is still there.
            if (NormalHandoff && !workerDone && cover.Visible && IsCandidate(targetWindow, true) && ForegroundAllowsCover()) {
                fadingCover = cover;
                cover = null;
                coverFadeStartedAt = Now();
                Mark("coverFadeStartedMs");
                fadingCover.FadeOut(CoverFadeMs, ui, FinishFade);
                return;
            }
            cover.Close();
            cover = null;
            CompleteRelease();
        }

        void FinishFade() {
            if (fadingCover == null) return;
            fadingCover.Close();
            fadingCover = null;
            CompleteRelease();
        }

        void CompleteRelease() {
            coverRevealed = true; Mark("coverReleasedMs");
            if (targetShownAt > 0) MarkRevealed();
            ReleaseStartupLock(); // the next click may now activate the running ChatGPT
            // Native reveal can precede login or a window replacement. It is
            // not a chat placement signal; keep the last known record intact.
            lock (gate) { timings["coverReleaseReason"] = releaseReason ?? "runner-ended"; timings["coverDarkChecks"] = confirmAttempts; }
            if (locationHook != IntPtr.Zero) { Native.UnhookWinEvent(locationHook); locationHook = IntPtr.Zero; }
        }
    }
}
