using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;

namespace ZLPreludeWindows {
    // One screen-space rectangle from the first black frame to the desktop window.
    // A replacement HWND inherits it. Only a deliberate drag changes its position.
    sealed class LaunchPlacement {
        internal Native.Rect Bounds { get; private set; }
        internal bool Maximized { get; private set; }
        sealed class MoveRequest { internal Native.Rect Borders, Outer; internal long SentAt = -1000; }
        readonly Dictionary<IntPtr, MoveRequest> moves = new Dictionary<IntPtr, MoveRequest>();
        readonly Stopwatch clock = Stopwatch.StartNew();

        internal LaunchPlacement(Native.Rect bounds, bool maximized) { Bounds = bounds; Maximized = maximized; }
        static int Width(Native.Rect r) { return r.Right - r.Left; }
        static int Height(Native.Rect r) { return r.Bottom - r.Top; }
        static Native.Rect Rect(int x, int y, int width, int height) {
            return new Native.Rect { Left = x, Top = y, Right = x + width, Bottom = y + height };
        }

        internal void Drag(Native.Rect origin, Point press, Point cursor, IntPtr window) {
            int width = Width(Bounds), height = Height(Bounds);
            if (Maximized) {
                // The cover may be dragged before the application even has an HWND.
                var placement = Native.WindowPlacement.Empty();
                bool known = window != IntPtr.Zero && Native.GetWindowPlacement(window, ref placement) &&
                    Width(placement.Normal) >= 320 && Height(placement.Normal) >= 240;
                width = known ? Width(placement.Normal) : Math.Max(320, width * 4 / 5);
                height = known ? Height(placement.Normal) : Math.Max(240, height * 4 / 5);
                Maximized = false;
            }
            int gripX = (int)((long)(press.X - origin.Left) * width / Width(origin));
            int gripY = (int)((long)(press.Y - origin.Top) * height / Height(origin));
            Bounds = Rect(cursor.X - gripX, cursor.Y - gripY, width, height);
        }

        // Caller verifies ownership. Moving another process must never block mouse input,
        // show a hidden window, or change the Z order of a restored window.
        internal bool MatchWindow(IntPtr window) {
            Native.Rect outer;
            if (Native.IsIconic(window) || !Native.GetWindowRect(window, out outer)) return false;
            var desired = Bounds;
            bool visible = Native.IsWindowVisible(window), zoomed = Native.IsZoomed(window);
            IntPtr monitor = Native.MonitorFromRect(ref desired, 2);
            bool sameMonitor = monitor == Native.MonitorFromRect(ref outer, 2);
            if (Maximized && zoomed && sameMonitor) return true;
            if (visible && (zoomed || Maximized)) {
                moves.Remove(window);
                var place = Native.WindowPlacement.Empty();
                var info = new Native.MonitorInfo { Size = Marshal.SizeOf(typeof(Native.MonitorInfo)) };
                if (!Native.GetWindowPlacement(window, ref place) || !Native.GetMonitorInfo(monitor, ref info)) return false;
                int insetX = info.Work.Left - info.Monitor.Left, insetY = info.Work.Top - info.Monitor.Top;
                if (!Maximized) {
                    place.Normal = Rect(desired.Left - insetX, desired.Top - insetY, Width(desired), Height(desired));
                } else if (!sameMonitor) {
                    int w = Math.Min(Width(info.Work), Width(place.Normal)), h = Math.Min(Height(info.Work), Height(place.Normal));
                    place.Normal = Rect(info.Monitor.Left + (Width(info.Work) - w) / 2, info.Monitor.Top + (Height(info.Work) - h) / 2, w, h);
                }
                place.Flags = 4; // WPF_ASYNCWINDOWPLACEMENT
                // A maximized window must restore onto the other monitor first.
                place.Show = Maximized && !(zoomed && !sameMonitor) ? 3 : 4; // SW_SHOWMAXIMIZED / SW_SHOWNOACTIVATE
                Native.SetWindowPlacement(window, ref place);
                return false;
            }
            if (!visible && (zoomed || (Maximized && sameMonitor))) return false;
            Native.Rect frame = outer;
            if (visible && !Native.FrameBounds(window, out frame)) return false;
            if (visible && frame.Equals(desired) && !moves.ContainsKey(window)) return true;
            MoveRequest last;
            if (!moves.TryGetValue(window, out last)) moves[window] = last = new MoveRequest();
            long now = clock.ElapsedMilliseconds;
            // A queued move can update USER before DWM. Reuse measured resize borders
            // during a drag; measuring the moving edge would feed jitter back into it.
            if (visible && now - last.SentAt >= 65) {
                var borders = new Native.Rect { Left = frame.Left - outer.Left, Top = frame.Top - outer.Top,
                    Right = outer.Right - frame.Right, Bottom = outer.Bottom - frame.Bottom };
                if (Math.Abs(borders.Left) > 64 || Math.Abs(borders.Top) > 64 ||
                    Math.Abs(borders.Right) > 64 || Math.Abs(borders.Bottom) > 64) return false;
                last.Borders = borders;
            }
            var b = visible ? last.Borders : new Native.Rect();
            int x = desired.Left - b.Left, y = desired.Top - b.Top;
            int width = visible ? Width(desired) + b.Left + b.Right : Width(outer);
            int height = visible ? Height(desired) + b.Top + b.Bottom : Height(outer);
            var requested = Rect(x, y, width, height);
            bool earlierMoveQueued = last.SentAt >= 0 && !last.Outer.Equals(requested);
            if (outer.Equals(requested) && !earlierMoveQueued) return !visible || frame.Equals(desired);
            if (last.Outer.Equals(requested) && now - last.SentAt < 65) return false;
            bool sameSize = width == Width(outer) && height == Height(outer);
            const uint move = 0x4000 | 0x0200 | 0x0010 | 0x0004; // ASYNCWINDOWPOS | NOOWNERZORDER | NOACTIVATE | NOZORDER
            if (Native.SetWindowPos(window, IntPtr.Zero, x, y, width, height, sameSize ? move | 1u : move)) {
                last.Outer = requested; last.SentAt = now;
            }
            return false;
        }
    }
}
