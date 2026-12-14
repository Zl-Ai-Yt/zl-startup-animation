using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace ZLPreludeWindows {
    sealed partial class HostContext {
        // This file is compiled only by the test runner. CoverTest starts no application.
        internal static void CheckDrag(string directory) {
            var host = new HostContext(Options.Parse(new[] { "--cover-test" }));
            host.monitor.Stop();
            host.runtimeDirectory = directory;
            var work = Screen.PrimaryScreen.WorkingArea;
            int left = work.Left + 40, top = work.Top + 30;
            string record = Json.Write(new System.Collections.Generic.Dictionary<string, object> {
                { "version", 1 }, { "left", left }, { "top", top }, { "right", left + 640 },
                { "bottom", top + 420 }, { "maximized", false }, { "dpi", 96 }
            });
            File.WriteAllText(Path.Combine(directory, "window-bounds.json"), record);
            host.PrepareLaunchCover();
            CoverWindow cover = host.cover;
            DragTests.Check(cover.Visible && cover.Bounds.Left == left && cover.Bounds.Top == top, "first paint uses saved position");
            DragTests.Mouse(cover, 0x0201, 80, 90);
            DragTests.Mouse(cover, 0x0202, 80, 90);
            DragTests.Check(cover.Visible && !host.releaseCover && !cover.Pressed, "left click leaves startup intact");
            DragTests.Mouse(cover, 0x0201, 80, 90);
            DragTests.Mouse(cover, 0x0200, 173, 145);
            left += 93; top += 55;
            DragTests.Check(cover.Pressed && cover.Bounds.Left == left && cover.Bounds.Top == top, "drag before process exists");

            host.launchedProcess = Process.GetCurrentProcess();
            host.launchPid = host.launchedProcess.Id;
            IntPtr first = DragTests.Window(work.Left + 4, work.Top + 7);
            host.TrackPendingWindow();
            Native.Rect frame;
            DragTests.Check(!Native.IsWindowVisible(first) && Native.GetWindowRect(first, out frame) &&
                frame.Left == left && frame.Top == top, "hidden window inherits position without showing");
            Native.ShowWindow(first, 4);
            host.OnWindowEvent(IntPtr.Zero, EventShow, first, 0, 0, 0, 0);
            DragTests.Aligned(host.launchPlacement, first, host.TrackTargetWindow, "first visible window");
            Native.SetWindowPos(first, IntPtr.Zero, work.Left + 8, work.Top + 10, 0, 0, 0x15);
            host.OnWindowEvent(IntPtr.Zero, EventLocation, first, 0, 0, 0, 0);
            DragTests.Check(cover.Bounds.Left == left && cover.Bounds.Top == top, "app restoring its position cannot move the cover");
            DragTests.Aligned(host.launchPlacement, first, host.TrackTargetWindow, "application restore corrected");

            IntPtr second = DragTests.Window(work.Left + 15, work.Top + 20);
            Native.ShowWindow(second, 4);
            host.OnWindowEvent(IntPtr.Zero, EventShow, second, 0, 0, 0, 0);
            DragTests.Check(host.targetWindow == second, "replacement adopted");
            host.RequestRelease("content-dark");
            host.ReleaseCoverNow();
            DragTests.Check(host.cover == cover && !host.coverRevealed, "handoff waits while left button is held");
            DragTests.Mouse(cover, 0x0200, 106, 74);
            left += 26; top -= 16;
            host.TrackTargetWindow();
            DragTests.Aligned(host.launchPlacement, first, host.TrackTargetWindow, "outgoing main window follows drag");
            DragTests.Aligned(host.launchPlacement, second, host.TrackTargetWindow, "replacement follows drag");
            DragTests.Mouse(cover, 0x0202, 77, 92);
            left -= 3; top += 2;
            DragTests.Check(!cover.Pressed && cover.Bounds.Left == left && cover.Bounds.Top == top, "last movement on button-up");
            var wait = Stopwatch.StartNew();
            do { host.ReleaseCoverNow(); System.Threading.Thread.Sleep(5); } while (host.cover != null && wait.ElapsedMilliseconds < 1000);
            host.CheckFade(cover);
            Native.FrameBounds(second, out frame);
            DragTests.Check(frame.Left == left && frame.Top == top, "actual window at release position");

            Native.ShowWindow(second, 3);
            Native.FrameBounds(second, out frame);
            var zoom = new LaunchPlacement(frame, true);
            DragTests.Check(zoom.MatchWindow(second) && Native.IsZoomed(second), "undragged maximum preserved");
            var grip = new Point((frame.Left + frame.Right) / 2, (frame.Top + frame.Bottom) / 2);
            zoom.Drag(frame, grip, new Point(grip.X + 60, grip.Y + 28), second);
            DragTests.Aligned(zoom, second, () => zoom.MatchWindow(second), "dragged maximized window restored under pointer");
            DragTests.Check(!Native.IsZoomed(second), "restored window state");
            var negative = new LaunchPlacement(frame, false);
            negative.Drag(frame, new Point(frame.Left + 92, frame.Top + 67), new Point(-1210, -90), IntPtr.Zero);
            DragTests.Check(negative.Bounds.Left == -1302 && negative.Bounds.Top == -157, "signed monitor coordinates");
            host.monitor.Dispose();
            DragTests.DestroyWindow(first); DragTests.DestroyWindow(second);
        }

        void CheckFade(CoverWindow original) {
            DragTests.Check(cover == null && fadingCover == original && !coverRevealed && revealedEpochMs == 0,
                "page cannot start during the native fade");
            var wait = Stopwatch.StartNew();
            while (!coverRevealed && wait.ElapsedMilliseconds < 1500) { Application.DoEvents(); Thread.Sleep(2); }
            DragTests.Check(fadingCover == null && original.Handle == IntPtr.Zero && coverRevealed && revealedEpochMs > 0,
                "native window closes before the reveal signal");
            DragTests.Check(Now() - coverFadeStartedAt >= CoverFadeMs - 5, "fade ran for its full duration");
            double at = revealedEpochMs;
            FinishFade();
            DragTests.Check(at == revealedEpochMs, "late completion does not restart the opening");
        }

        internal static void CheckFirstShowHandoff(bool timeout) {
            var host = new HostContext(Options.Parse(new[] { "--cover-test" }));
            host.monitor.Stop();
            host.launchedProcess = Process.GetCurrentProcess();
            host.launchPid = host.launchedProcess.Id;
            var work = Screen.PrimaryScreen.WorkingArea;
            IntPtr window = DragTests.Window(work.Left + 60, work.Top + 60);
            Native.ShowWindow(window, 4);
            host.OnWindowEvent(IntPtr.Zero, EventShow, window, 0, 0, 0, 0);
            var original = host.cover;
            DragTests.Check(original.Visible && !host.WindowSettled(host.targetShownAt + 61), "first show must cover the OS transition");
            DragTests.Check(host.WindowSettled(host.targetShownAt + FirstWindowSettleMs), "normal first show has a bounded wait");
            Native.Rect bounds;
            Native.GetWindowRect(window, out bounds);
            var wait = Stopwatch.StartNew();
            while (!host.WindowSettled(host.Now()) && wait.ElapsedMilliseconds < 1000) { Application.DoEvents(); Thread.Sleep(2); }
            DragTests.Check(host.WindowSettled(host.Now()), "window has settled");
            host.FinishDarkConfirmation(window, host.targetChangedAt + 1, bounds, true);
            host.FinishDarkConfirmation(IntPtr.Zero, host.targetChangedAt, bounds, true);
            bounds.Left++;
            host.FinishDarkConfirmation(window, host.targetChangedAt, bounds, true);
            DragTests.Check(!host.releaseCover, "discard stale samples after window changes");
            if (timeout) {
                host.RequestRelease("shown-timeout");
                host.ReleaseCoverNow();
            } else {
                // Emulate one black frame, a dark-grey loading page, then the real curtain.
                // Complete the initial paint before counting PrintWindow requests.
                Application.DoEvents();
                DragTests.PrintFrame = 0;
                host.releaseRequestedAt = host.Now();
                host.releaseRequested = true;
                host.StartDarkConfirmation();
                wait.Restart();
                while (host.cover != null && wait.ElapsedMilliseconds < 2500) {
                    Application.DoEvents();
                    Thread.Sleep(2);
                }
                DragTests.Check(host.releaseReason == "content-dark" && host.confirmAttempts >= 4,
                    "two consecutive black frames, got " + host.releaseReason + " after " + host.confirmAttempts + " samples, prints " + DragTests.PrintFrame);
                DragTests.PrintFrame = -1;
            }
            host.CheckFade(original);
            Console.WriteLine(Json.Write(host.timings));
            host.monitor.Dispose();
            DragTests.DestroyWindow(window);
        }

        internal static void CheckFirstRun() {
            var host = new HostContext(Options.Parse(new[] { "--cover-test" }));
            host.monitor.Stop();
            host.PrepareLaunchCover();
            host.launchedProcess = Process.GetCurrentProcess();
            host.launchPid = host.launchedProcess.Id;
            var work = Screen.PrimaryScreen.WorkingArea;
            IntPtr window = DragTests.Window(work.Left + 53, work.Top + 62);
            host.TrackTargetWindow();
            System.Threading.Thread.Sleep(35);
            host.TrackTargetWindow();
            var cover = host.cover;
            DragTests.Check(cover.Visible && !Native.IsWindowVisible(window), "first run covers a stable hidden window");
            Native.Rect first = cover.Bounds;
            Native.SetWindowPos(window, IntPtr.Zero, work.Left + 140, work.Top + 100, 0, 0, 0x15);
            Native.ShowWindow(window, 4);
            host.OnWindowEvent(IntPtr.Zero, EventShow, window, 0, 0, 0, 0);
            DragTests.Aligned(host.launchPlacement, window, host.TrackTargetWindow, "first-run position retained");
            DragTests.Check(cover.Bounds.Equals(first), "first-run cover never jumps");
            DragTests.Mouse(cover, 0x0201, 100, 100);
            DragTests.Mouse(cover, 0x0200, 120, 130);
            DragTests.Mouse(cover, 0x001f, 0, 0);
            DragTests.Check(!cover.Pressed && cover.Visible && !host.releaseCover, "cancelled capture leaves the cover in place");
            host.DismissCover();
            DragTests.Check(!cover.Visible && host.fadingCover == null && host.coverRevealed, "manual dismissal remains immediate");
            host.monitor.Dispose(); DragTests.DestroyWindow(window);
        }
    }

    static class DragTests {
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desktop);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort RegisterClass(ref WindowClass cls);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowEx(int ex, string cls, string name, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] internal static extern bool DestroyWindow(IntPtr window);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
        delegate IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        internal static int PrintFrame = -1;
        static IntPtr PaintWindow(IntPtr hwnd, uint msg, IntPtr w, IntPtr l) {
            if (msg == 0x0014 && PrintFrame >= 0) { // WM_ERASEBKGND during PrintWindow
                using (var g = Graphics.FromHdc(w)) {
                    g.Clear(++PrintFrame == 2 ? Color.FromArgb(22, 22, 22) : Color.Black);
                    g.Flush(System.Drawing.Drawing2D.FlushIntention.Sync);
                }
                return new IntPtr(1);
            }
            return DefWindowProc(hwnd, msg, w, l);
        }
        static readonly WindowProc procedure = PaintWindow;
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct WindowClass {
            public uint style; public WindowProc procedure; public int classBytes, windowBytes;
            public IntPtr instance, icon, cursor, brush; public string menu, name;
        }
        internal static void Check(bool ok, string what) { if (!ok) throw new Exception(what); }
        internal static IntPtr Window(int x, int y) {
            IntPtr h = CreateWindowEx(0x40000, "Chrome_WidgetWin_1", "Drag test", 0xcf0000, x, y, 640, 420,
                IntPtr.Zero, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
            if (h == IntPtr.Zero) throw new Win32Exception();
            return h;
        }
        internal static void Mouse(CoverWindow cover, int message, int x, int y) {
            SendMessage(cover.Handle, message, message == 0x0202 ? IntPtr.Zero : new IntPtr(1), new IntPtr((y << 16) | (ushort)x));
        }
        internal static void Aligned(LaunchPlacement placement, IntPtr window, Action tick, string what) {
            var timeout = Stopwatch.StartNew();
            Native.Rect rect;
            do {
                if (Native.FrameBounds(window, out rect) && rect.Equals(placement.Bounds)) return;
                tick();
                System.Threading.Thread.Sleep(5);
            } while (timeout.ElapsedMilliseconds < 500);
            throw new Exception(what);
        }
        static void CheckQueuedMoves(IntPtr desk) {
            IntPtr window = IntPtr.Zero;
            Exception failure = null;
            using (var ready = new ManualResetEvent(false))
            using (var pump = new ManualResetEvent(false))
            using (var done = new ManualResetEvent(false)) {
                var thread = new Thread(delegate() {
                    try {
                        if (!SetThreadDesktop(desk)) throw new Win32Exception();
                        window = Window(40, 50);
                        Native.ShowWindow(window, 4);
                        ready.Set();
                        // A busy application has a separate input queue. Hold it until the
                        // cover has received multiple moves, including a change of direction.
                        pump.WaitOne(3000);
                        while (!done.WaitOne(1)) Application.DoEvents();
                    } catch (Exception e) { failure = e; ready.Set(); }
                    finally { if (window != IntPtr.Zero) DestroyWindow(window); }
                });
                thread.IsBackground = true; thread.Start();
                try {
                    Check(ready.WaitOne(3000) && failure == null && window != IntPtr.Zero, "separate window thread");
                    Native.Rect r; Check(Native.FrameBounds(window, out r), "initial asynchronous window frame");
                    var p = new LaunchPlacement(r, false);
                    var from = new Point(r.Left + 20, r.Top + 40);
                    var watch = Stopwatch.StartNew();
                    p.Drag(r, from, new Point(from.X + 100, from.Y + 30), window);
                    p.MatchWindow(window);
                    p.Drag(r, from, new Point(from.X - 20, from.Y + 7), window);
                    p.MatchWindow(window);
                    p.Drag(r, from, from, window);
                    p.MatchWindow(window);
                    Check(watch.ElapsedMilliseconds < 1500, "busy target cannot block drag input");
                    pump.Set();
                    Thread.Sleep(100);
                    Native.Rect result;
                    Check(Native.FrameBounds(window, out result) && result.Equals(r), "latest queued move wins when drag returns to its start");
                } finally { pump.Set(); done.Set(); thread.Join(3000); }
            }
        }
        static int Main(string[] args) {
            try {
                // Never switch the input desktop, move the real cursor or launch ChatGPT.
                var desk = CreateDesktop("AnimationDrag-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, IntPtr.Zero);
                if (desk == IntPtr.Zero || !SetThreadDesktop(desk)) throw new Win32Exception();
                Native.SetProcessDpiAwarenessContext(new IntPtr(-4));
                var cls = new WindowClass { procedure = procedure, instance = GetModuleHandle(null), name = "Chrome_WidgetWin_1" };
                if (RegisterClass(ref cls) == 0) throw new Win32Exception();
                HostContext.CheckDrag(args[0]);
                HostContext.CheckFirstRun();
                HostContext.CheckFirstShowHandoff(false);
                HostContext.CheckFirstShowHandoff(true);
                CheckQueuedMoves(desk);
                return 0;
            } catch (Exception error) { Console.Error.WriteLine(error); return 1; }
        }
    }
}
