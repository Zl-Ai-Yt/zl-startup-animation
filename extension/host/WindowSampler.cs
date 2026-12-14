// Reusable capture of a window's own composed content, for the cover's dark check.
// Part of the native launcher (startup-host.exe); build with extension\host\build.cmd.
using System;
using System.Runtime.InteropServices;

namespace ZLPreludeWindows {
    // Reuse the memory DC and DIB until the window size changes.
    sealed class WindowSampler : IDisposable {
        IntPtr memory, bitmap, previous, bits;
        int width, height;

        // The page paints #000. An ordinary dark-grey app surface is not the curtain.
        internal bool IsDark(IntPtr window, out Native.Rect rect) {
            rect = new Native.Rect();
            if (window == IntPtr.Zero || !Native.IsWindow(window) || !Native.IsWindowVisible(window) || !Native.GetWindowRect(window, out rect)) return false;
            int w = rect.Right - rect.Left, h = rect.Bottom - rect.Top;
            if (w < 64 || h < 64 || w > 16384 || h > 16384) return false;
            if ((w != width || h != height) && !Allocate(w, h)) return false;
            // Start from white: if PrintWindow paints nothing, the check fails safe.
            Native.PatBlt(memory, 0, 0, width, height, 0x00FF0062 /* WHITENESS */);
            if (!Native.PrintWindow(window, memory, 2 /* PW_RENDERFULLCONTENT */)) return false;
            int bright = 0, dark = 0, total = 0, top = Math.Min(height / 4, 56);
            for (int y = top + (height - top) / 32; y < height - height / 32; y += Math.Max(1, (height - top) / 18)) {
                for (int x = width / 32; x < width - width / 32; x += Math.Max(1, width / 28)) {
                    int offset = (y * width + x) * 4;
                    int b = Marshal.ReadByte(bits, offset), g = Marshal.ReadByte(bits, offset + 1), r = Marshal.ReadByte(bits, offset + 2);
                    total++;
                    if (r > 200 && g > 200 && b > 200) bright++; else if (r < 9 && g < 9 && b < 9) dark++;
                }
            }
            return total > 0 && bright * 100 < total * 3 && dark * 100 >= total * 85;
        }

        bool Allocate(int w, int h) {
            Release();
            IntPtr screen = Native.GetDC(IntPtr.Zero);
            try {
                memory = Native.CreateCompatibleDC(screen);
                if (memory == IntPtr.Zero) return false;
                var info = new Native.BitmapInfo { Size = 40, Width = w, Height = -h, Planes = 1, BitCount = 32 };
                bitmap = Native.CreateDIBSection(memory, ref info, 0, out bits, IntPtr.Zero, 0);
                if (bitmap == IntPtr.Zero) { Release(); return false; }
                previous = Native.SelectObject(memory, bitmap);
                width = w; height = h;
                return true;
            } finally { Native.ReleaseDC(IntPtr.Zero, screen); }
        }

        void Release() {
            if (previous != IntPtr.Zero) Native.SelectObject(memory, previous);
            if (bitmap != IntPtr.Zero) Native.DeleteObject(bitmap);
            if (memory != IntPtr.Zero) Native.DeleteDC(memory);
            memory = bitmap = previous = bits = IntPtr.Zero;
            width = height = 0;
        }

        public void Dispose() { Release(); }
    }
}
