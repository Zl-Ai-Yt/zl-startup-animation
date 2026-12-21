// Launcher state, timing marks and the UI-thread monitor loop.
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
    sealed partial class HostContext : ApplicationContext {
        const uint EventCreate = 0x8000, EventDestroy = 0x8001, EventShow = 0x8002, EventHide = 0x8003, EventLocation = 0x800B;
        readonly Options options;
        readonly System.Windows.Forms.Timer monitor;
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly object gate = new object();
        readonly Dictionary<string, object> timings = new Dictionary<string, object>();
        readonly SynchronizationContext ui;
        readonly Native.WinEventProc windowEvents;
        CoverWindow cover;
        Target target;
        AppProfile profile; // extension\app-profile.json, loaded by the worker before discovery
        volatile bool releaseCover, releaseRequested, workerDone, coverRevealed;
        volatile int launchPid;
        long launchedAt, coverShownAt;
        long targetShownAt, coverFadeStartedAt;
        // Newer ChatGPT builds replace the main window's page about two seconds after it
        // appears. While the runner waits for that replacement it renews a short hold, so
        // the swap stays behind this cover. Bounded: CoverHoldCapMs after the window shows.
        // The runner waits up to 12 s of page age for a replacement it expects
        // (run-windows.mjs firstPageHold); the cap leaves room for that and the swap itself.
        const long CoverHoldRenewMs = 1500, CoverHoldCapMs = 15000;
        long holdUntil, releaseRequestedAt;
        // Last known ChatGPT window bounds (runtime-temp\window-bounds.json) let the cover
        // appear the moment the shortcut is clicked, instead of seconds later when ChatGPT
        // creates its window. Safe to delete; it is rebuilt during the next session.
        string runtimeDirectory, lastBoundsRecord;
        long lastSeedProbe;
        bool haveBounds;
        const uint MoveStart = 0x000A, MoveEnd = 0x000B;
        IntPtr moveHook, movingWindow, pendingWindowSave;
        Native.Rect pendingFrame;
        int placementSerial;
        IntPtr targetWindow, processHook, locationHook;
        Process launchedProcess;
        IntPtr launchForeground;
        string failure;
        int resultCode, confirmAttempts;
        bool targetCreatedMarked, exitChecked, confirming;
        // Even without a replacement, Windows animates the first show for about 250 ms.
        // A replacement also has an outgoing window whose animation can start later.
        const long FirstWindowSettleMs = 280, WindowSettleMs = 400, TargetMissingGraceMs = 1000;
        long targetChangedAt, targetMissingSince;
        string releaseReason;
        // Set when the launched ChatGPT passed its activation to another instance (HandOff).
        volatile bool handedOff;
        // Unix ms at which the window became visible to the user (cover released, or shown
        // without a cover). The page times its half-second intro from this moment.
        double revealedEpochMs;
        // The runner's stdin. Replies (worker thread) and pushed events (UI thread) share it.
        StreamWriter runnerWriter;
        string runnerNonce;
        readonly object runnerWriteGate = new object();
        Process runner;
        // One startup at a time per package (AcquireStartupLock).
        Semaphore startupLock;
        int startupLockHeld;
        static readonly uint OwnProcess = (uint)Process.GetCurrentProcess().Id;

        void Mark(string name) { lock (gate) timings[name] = Math.Round(clock.Elapsed.TotalMilliseconds, 3); }

        // Ordered cover and target-window events for the diagnostic report (bounded).
        readonly List<object> trace = new List<object>();
        void Trace(string what) {
            lock (gate) {
                if (trace.Count >= 80) return;
                trace.Add(clock.Elapsed.TotalMilliseconds.ToString("0.0", CultureInfo.InvariantCulture) + " " + what);
                timings["trace"] = trace.ToArray();
            }
        }
        long Now() { return clock.ElapsedMilliseconds; }

        internal HostContext(Options options) {
            this.options = options;
            timings["schema"] = 1; timings["product"] = "ZL-Prelude-Windows"; timings["productVersion"] = "1.1.4"; timings["launcher"] = "native"; timings["packageRoot"] = options.Root;
            ui = new WindowsFormsSynchronizationContext();
            SynchronizationContext.SetSynchronizationContext(ui);
            windowEvents = OnWindowEvent;
            monitor = new System.Windows.Forms.Timer { Interval = 16 };
            monitor.Tick += Tick;
            monitor.Start();
            Task.Run(new Action(Run));
            // Create the cover on the UI thread while the worker verifies the target, so
            // showing it later costs no window creation or first-use JIT. Nothing is shown
            // until ChatGPT itself shows a window: a black box on its own reads as a stray window.
            if (options.Cover || options.CoverTest) cover = new CoverWindow(() => ui.Post(_ => DismissCover(), null), DragCover);
        }

        void RequestRelease(string reason) { if (releaseReason == null) releaseReason = reason; releaseCover = true; }

        // The launched ChatGPT exited before showing a window. If another ChatGPT is running,
        // it handed its activation over to that instance (see HandedOffException).
        bool TargetHandedOff() {
            if (exitChecked) return handedOff;
            exitChecked = true;
            if (targetShownAt == 0 && target != null && Running(target.Executable, launchPid).Length != 0) HandOff();
            return handedOff;
        }
        void DismissCover() { if (cover == null) return; RequestRelease("dismissed"); Mark("coverDismissedMs"); ReleaseCoverNow(); }

        void Tick(object sender, EventArgs e) {
            if (cover != null) cover.PollDrag();
            if (options.CoverTest) CoverTestTick();
            else if (options.Cover && launchPid > 0 && !releaseCover) {
                long now = Now();
                if (launchedProcess == null || launchedProcess.HasExited) { if (!TargetHandedOff()) { RequestRelease("target-exited"); Mark("targetExitedMs"); } }
                else if (targetShownAt == 0 && now - launchedAt > 20000) { RequestRelease("no-window-timeout"); Mark("coverFailSafeMs"); }
                // PrintWindow can block on a busy app. Keep the UI-thread fail-safe active.
                else if (now - targetShownAt > 2500 && Interlocked.Read(ref holdUntil) < now && WindowSettled(now) &&
                    (!confirming || now >= ConfirmationDeadline())) { RequestRelease("shown-timeout"); Mark("coverFailSafeMs"); }
                else if (targetShownAt > 0 && now - targetShownAt > CoverHoldCapMs) { RequestRelease("hold-timeout"); Mark("coverFailSafeMs"); }
                else TrackTargetWindow();
            } else if (cover != null && NormalHandoff && !workerDone && launchPid > 0) {
                TrackTargetWindow();
            } else if (!options.CoverTest && launchPid > 0 && targetShownAt == 0 && launchedProcess != null) {
                if (launchedProcess.HasExited) TargetHandedOff();
                else {
                    IntPtr found = FindTargetWindow();
                    if (found != IntPtr.Zero) { targetWindow = found; MarkShown(found); }
                }
            }
            if (releaseCover && cover != null) ReleaseCoverNow();
            // Do not strand the renderer if desktop composition stops during the fade.
            if (fadingCover != null && (workerDone || !ForegroundAllowsCover() ||
                Now() - coverFadeStartedAt > CoverFadeMs + 100)) FinishFade();
            if (coverRevealed && !workerDone && monitor.Interval != 1000) monitor.Interval = 1000;
            // A fresh installation may seed its first verified chat rectangle.
            // Never use the periodic sampler to overwrite a remembered position.
            if (!haveBounds && coverRevealed && !workerDone && launchPid > 0 && !options.CoverTest &&
                movingWindow == IntPtr.Zero && Now() - lastSeedProbe >= 2000) {
                lastSeedProbe = Now();
                if (File.Exists(Path.Combine(runtimeDirectory, "window-bounds.json"))) haveBounds = true;
                else if (PlacementTarget(targetWindow)) {
                    CancelPlacement();
                    RequestPlacement(targetWindow, "seed");
                }
            }
            if (!workerDone) return;
            CloseUpdateNotice();
            monitor.Stop(); monitor.Dispose();
            if (cover != null) { cover.Close(); cover = null; }
            Unhook();
            if (launchedProcess != null) { launchedProcess.Dispose(); launchedProcess = null; }
            // Closing the target during attachment can time out the connection.
            // Keep the failure in the report without displaying a delayed dialog.
            bool windowClosed = failure != null && launchPid > 0 && targetShownAt > 0 && FindTargetWindow() == IntPtr.Zero;
            if (windowClosed) lock (gate) timings["errorDialog"] = "not shown: the app window was closed";
            try { WriteReport(); } catch (Exception error) { if (failure == null) { failure = error.Message; resultCode = 1; } }
            if (failure != null && !windowClosed && !options.Check && !options.SelfTest && !options.CoverTest)
                LaunchMessages.Show(failure);
            Environment.ExitCode = resultCode;
            ExitThread();
        }

        void CoverTestTick() {
            if (coverShownAt == 0) {
                var area = Screen.PrimaryScreen.WorkingArea;
                var rect = new Native.Rect { Left = area.Left + (area.Width - 640) / 2, Top = area.Top + (area.Height - 400) / 2 };
                rect.Right = rect.Left + 640; rect.Bottom = rect.Top + 400;
                cover.Place(rect, true); cover.Show();
                coverShownAt = Math.Max(1, Now()); Mark("coverShownMs");
                return;
            }
            if (workerDone || Now() - coverShownAt < 800) return;
            // Verify the composed screen, not just the bitmap handed to the window.
            var bounds = cover.Bounds;
            int width = bounds.Right - bounds.Left - 32, height = bounds.Bottom - bounds.Top - 32;
            string sample;
            bool black = SampleScreen(bounds.Left + 16, bounds.Top + 16, width, height, out sample);
            lock (gate) { timings["coverAllPixelsBlack"] = black; if (sample != null) timings["coverSample"] = sample; }
            if (!black) { failure = "The native cover rendered non-black pixels."; resultCode = 1; }
            releaseCover = true; workerDone = true;
        }

        static bool SampleScreen(int x, int y, int width, int height, out string sample) {
            sample = null;
            IntPtr screen = Native.GetDC(IntPtr.Zero), memory = Native.CreateCompatibleDC(screen), bits, bitmap = IntPtr.Zero, previous = IntPtr.Zero;
            try {
                var info = new Native.BitmapInfo { Size = 40, Width = width, Height = -height, Planes = 1, BitCount = 32 };
                bitmap = Native.CreateDIBSection(memory, ref info, 0, out bits, IntPtr.Zero, 0);
                if (bitmap == IntPtr.Zero) return false;
                previous = Native.SelectObject(memory, bitmap);
                if (!Native.BitBlt(memory, 0, 0, width, height, screen, x, y, 0x00CC0020)) { sample = "capture failed"; return false; }
                var pixels = new byte[width * height * 4];
                Marshal.Copy(bits, pixels, 0, pixels.Length);
                int different = 0, first = -1;
                for (int i = 0; i < pixels.Length; i += 4) if (pixels[i] != 0 || pixels[i + 1] != 0 || pixels[i + 2] != 0) { different++; if (first < 0) first = i; }
                if (different == 0) return true;
                sample = different + " pixels, first at " + (first / 4 % width) + "," + (first / 4 / width) + " rgb " + pixels[first + 2] + "," + pixels[first + 1] + "," + pixels[first];
                return false;
            } finally {
                if (previous != IntPtr.Zero) Native.SelectObject(memory, previous);
                if (bitmap != IntPtr.Zero) Native.DeleteObject(bitmap);
                Native.DeleteDC(memory); Native.ReleaseDC(IntPtr.Zero, screen);
            }
        }
    }
}
