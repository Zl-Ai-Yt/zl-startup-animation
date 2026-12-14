// The draggable, non-activating cover displayed during startup.
// Part of the native launcher (startup-host.exe); build with extension\host\build.cmd.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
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
    sealed class CoverWindow : NativeWindow {
        const int WsPopup = unchecked((int)0x80000000), WsExLayered = 0x80000, WsExToolWindow = 0x80, WsExNoActivate = 0x08000000, WsExTopmost = 0x8;
        static readonly IntPtr TopmostWindow = new IntPtr(-1);
        readonly Action dismissed;
        readonly Action<Native.Rect, Point, Point> dragged;
        Native.Rect pressBounds;
        Point pressPoint, lastPoint;
        bool pressed, moving, fading;
        Native.Rect bounds;
        bool visible, painted;
        int corner = -1;
        float logoScale, paintedScale = -1;
        // Where the mark's box starts on screen. ChatGPT's first window, its replacement and
        // the remembered bounds differ by a pixel or two in size (measured: 1853, 1855 and
        // 1855 wide), and a mark re-centred on each of them twitched sideways twice during
        // one launch. It keeps its place on screen while the window's centre stays within
        // MarkHold pixels of it; a window that really is somewhere else gets it centred anew.
        const int MarkHold = 4;
        int markX, markY;
        internal static bool KeepsMark(int x, int y, int heldX, int heldY) { return Math.Abs(x - heldX) <= MarkHold && Math.Abs(y - heldY) <= MarkHold; }
        // DPI scale of the covered window; the mark is drawn at 56 * scale device pixels.
        internal float LogoScale { get { return logoScale; } set { logoScale = value > 0 && value < 10 ? value : 1; } }
        internal CoverWindow(Action onDismissed, Action<Native.Rect, Point, Point> onDragged) {
            dismissed = onDismissed;
            dragged = onDragged;
            CreateHandle(new CreateParams { Caption = "ChatGPT startup cover", Style = WsPopup, ExStyle = WsExLayered | WsExToolWindow | WsExNoActivate | WsExTopmost, Width = 1, Height = 1 });
            int disabled = 1;
            Native.DwmSetWindowAttribute(Handle, 3, ref disabled, 4);
        }
        internal bool Visible { get { return visible; } }
        internal Native.Rect Bounds { get { return bounds; } }
        internal bool Place(Native.Rect rect, bool rounded) {
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            if (width < 1 || height < 1 || width > 16384 || height > 16384 || Handle == IntPtr.Zero) return false;
            int preference = rounded ? 2 : 1;
            if (preference != corner) { Native.DwmSetWindowAttribute(Handle, 33, ref preference, 4); corner = preference; }
            bool samePaint = painted && paintedScale == logoScale;
            if (samePaint && bounds.Left == rect.Left && bounds.Top == rect.Top && bounds.Right == rect.Right && bounds.Bottom == rect.Bottom) return true;
            if (samePaint && bounds.Right - bounds.Left == width && bounds.Bottom - bounds.Top == height) {
                // Same picture, moved as a whole: the mark goes with it.
                if (!Native.SetWindowPos(Handle, TopmostWindow, rect.Left, rect.Top, 0, 0, 0x0001 | 0x0010)) return false;
                markX += rect.Left - bounds.Left; markY += rect.Top - bounds.Top;
            } else {
                int x = rect.Left + BrandMark.Origin(width, logoScale), y = rect.Top + BrandMark.Origin(height, logoScale);
                if (!samePaint || !KeepsMark(x, y, markX, markY)) { markX = x; markY = y; }
                Paint(rect.Left, rect.Top, width, height);
            }
            bounds = rect; return true;
        }
        void Paint(int x, int y, int width, int height) {
            IntPtr screen = Native.GetDC(IntPtr.Zero), memory = Native.CreateCompatibleDC(screen), bits, bitmap = IntPtr.Zero, previous = IntPtr.Zero;
            try {
                var info = new Native.BitmapInfo { Size = 40, Width = width, Height = -height, Planes = 1, BitCount = 32 };
                // A new DIB section is zero-filled: black. Constant alpha 255 ignores its alpha bytes.
                bitmap = Native.CreateDIBSection(memory, ref info, 0, out bits, IntPtr.Zero, 0);
                if (bitmap == IntPtr.Zero) throw new Win32Exception();
                BrandMark.Draw(bits, width, height, logoScale, markX - x, markY - y);
                previous = Native.SelectObject(memory, bitmap);
                var position = new Native.PointI { X = x, Y = y };
                var size = new Native.SizeI { Width = width, Height = height };
                var origin = new Native.PointI();
                var blend = new Native.Blend { SourceConstantAlpha = 255 };
                if (!Native.UpdateLayeredWindow(Handle, screen, ref position, ref size, memory, ref origin, 0, ref blend, 2)) throw new Win32Exception();
                painted = true; paintedScale = logoScale;
            } finally {
                if (previous != IntPtr.Zero) Native.SelectObject(memory, previous);
                if (bitmap != IntPtr.Zero) Native.DeleteObject(bitmap);
                Native.DeleteDC(memory); Native.ReleaseDC(IntPtr.Zero, screen);
            }
        }
        internal void Show() {
            if (!painted || Handle == IntPtr.Zero) return;
            Native.SetWindowPos(Handle, TopmostWindow, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0040);
            visible = true;
        }
        internal void Hide() {
            if (!visible || Handle == IntPtr.Zero) return;
            EndPress();
            Native.ShowWindow(Handle, 0); visible = false;
        }
        internal void Close() { closed = true; Hide(); if (Handle != IntPtr.Zero) DestroyHandle(); }
        volatile bool closed;
        // The hand-over to the page: the cover fades out over the page's own black picture
        // with the same mark, instead of vanishing in one frame. What differs between the two
        // (a mark that sits a pixel or two beside the page's when ChatGPT opened its window
        // at another size than last time, the window's own border and buttons) then blends
        // in rather than jumps. One step per composed frame; the window is closed on the UI
        // thread when the fade has run, or earlier by Close.
        internal void FadeOut(int milliseconds, SynchronizationContext ui, Action finished) {
            IntPtr handle = Handle;
            if (!visible || handle == IntPtr.Zero || milliseconds <= 0 || ui == null) { finished(); return; }
            fading = true;
            EndPress();
            // A layered window with WS_EX_TRANSPARENT passes new gestures to the page
            // underneath, including during the last few frames of the fade.
            Native.SetWindowLongPtr(handle, -20, new IntPtr(Native.GetWindowLongPtr(handle, -20).ToInt64() | 0x20));
            ThreadPool.QueueUserWorkItem(state => {
                try {
                    var watch = Stopwatch.StartNew();
                    while (!closed) {
                        double t = watch.Elapsed.TotalMilliseconds / milliseconds;
                        if (t >= 1) break;
                        var blend = new Native.Blend { SourceConstantAlpha = (byte)Math.Round(255 * (1 - t * t * (3 - 2 * t))) };
                        if (!Native.UpdateLayeredWindowAlpha(handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref blend, 2)) break;
                        if (Native.DwmFlush() != 0) Thread.Sleep(5);
                    }
                } catch (Exception) { }
                try { ui.Post(_ => finished(), null); } catch (Exception) { }
            });
        }
        internal bool Pressed { get { return pressed; } }
        void EndPress() {
            pressed = moving = false;
            if (Handle != IntPtr.Zero && Native.GetCapture() == Handle) Native.ReleaseCapture();
        }
        void MovePress(Point point) {
            if (!pressed || point == lastPoint) return;
            lastPoint = point;
            var threshold = SystemInformation.DragSize;
            if (!moving && Math.Abs(point.X - pressPoint.X) < Math.Max(1, threshold.Width / 2) &&
                Math.Abs(point.Y - pressPoint.Y) < Math.Max(1, threshold.Height / 2)) return;
            moving = true;
            dragged(pressBounds, pressPoint, point);
        }
        // Capture on a non-activating window can miss input outside its visible area.
        internal void PollDrag() {
            if (!pressed) return;
            MovePress(Cursor.Position);
            if (Native.GetAsyncKeyState(SystemInformation.MouseButtonsSwapped ? 2 : 1) >= 0) EndPress();
        }
        Point ScreenPoint(IntPtr clientCoords) {
            int xy = unchecked((int)clientCoords.ToInt64());
            return new Point(bounds.Left + (short)xy, bounds.Top + (short)(xy >> 16));
        }
        protected override void WndProc(ref Message message) {
            if (message.Msg == 0x0021) { message.Result = new IntPtr(3); return; }
            switch (message.Msg) {
                case 0x0201: // WM_LBUTTONDOWN
                    if (!visible || fading || pressed) return;
                    pressBounds = bounds;
                    lastPoint = pressPoint = ScreenPoint(message.LParam);
                    pressed = true;
                    Native.SetCapture(Handle);
                    return;
                case 0x0200: if (pressed) MovePress(ScreenPoint(message.LParam)); break;
                case 0x0202: if (pressed) { MovePress(ScreenPoint(message.LParam)); EndPress(); } return;
                case 0x0215: case 0x001F: EndPress(); break; // capture changed or cancelled
                case 0x0204: if (!fading && dismissed != null) dismissed(); return;
            }
            base.WndProc(ref message);
        }
    }
}
