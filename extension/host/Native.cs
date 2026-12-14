// Win32 / DWM / WinTrust interop and small native helpers.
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
    static class Native {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern int GetPackagesByPackageFamily(string family, ref uint count, IntPtr names, ref uint length, IntPtr buffer);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern int GetPackagePathByFullName(string name, ref uint length, StringBuilder path);
        [DllImport("kernel32.dll")] internal static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long fileTime);

        // Wall-clock time in Unix milliseconds with sub-millisecond resolution, comparable
        // with a page's performance.timeOrigin + performance.now().
        internal static double EpochMs() {
            long fileTime;
            try { GetSystemTimePreciseAsFileTime(out fileTime); }
            catch (EntryPointNotFoundException) { fileTime = DateTime.UtcNow.ToFileTimeUtc(); }
            return (fileTime - 116444736000000000L) / 10000.0;
        }

        // The image path the kernel recorded when the process was created, or null if the
        // process is gone. Unlike Process.MainModule (a walk of the target's loader list),
        // it is reliable while the process is still starting or already exiting.
        internal static string ImagePath(int processId) {
            IntPtr handle = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, processId);
            if (handle == IntPtr.Zero) return null;
            try {
                var name = new StringBuilder(1024);
                int size = name.Capacity;
                return QueryFullProcessImageName(handle, 0, name, ref size) ? name.ToString(0, size) : null;
            } finally { CloseHandle(handle); }
        }
        [DllImport("iphlpapi.dll")] internal static extern uint GetExtendedTcpTable(IntPtr table, ref uint size, bool order, int family, int tableClass, uint reserved);
        [DllImport("user32.dll")] internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] internal static extern bool SetProcessDPIAware();
        internal delegate bool EnumWindow(IntPtr window, IntPtr data);
        [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumWindow callback, IntPtr data);
        [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
        [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr window);
        [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] internal static extern bool IsZoomed(IntPtr window);
        [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] internal static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
        [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr window, out Rect rect);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] internal static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] internal static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
        [DllImport("user32.dll")] internal static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
        [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr window, int command);
        [DllImport("user32.dll")] internal static extern bool GetWindowPlacement(IntPtr window, ref WindowPlacement placement);
        [DllImport("user32.dll")] internal static extern bool SetWindowPlacement(IntPtr window, ref WindowPlacement placement);
        [DllImport("user32.dll")] internal static extern IntPtr SetCapture(IntPtr window);
        [DllImport("user32.dll")] internal static extern IntPtr GetCapture();
        [DllImport("user32.dll")] internal static extern bool ReleaseCapture();
        [DllImport("user32.dll")] internal static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] internal static extern IntPtr GetDC(IntPtr window);
        [DllImport("user32.dll")] internal static extern int ReleaseDC(IntPtr window, IntPtr dc);
        [DllImport("user32.dll")] internal static extern bool UpdateLayeredWindow(IntPtr window, IntPtr screen, ref PointI position, ref SizeI size, IntPtr source, ref PointI sourcePosition, uint key, ref Blend blend, uint flags);
        // Only the constant alpha of a layered window: place, size and picture stay as they are.
        [DllImport("user32.dll", EntryPoint = "UpdateLayeredWindow")] internal static extern bool UpdateLayeredWindowAlpha(IntPtr window, IntPtr screen, IntPtr position, IntPtr size, IntPtr source, IntPtr sourcePosition, uint key, ref Blend blend, uint flags);
        [DllImport("user32.dll")] internal static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
        [DllImport("gdi32.dll")] internal static extern bool PatBlt(IntPtr dc, int x, int y, int width, int height, uint rop);
        // 1 ms scheduler resolution for the short, bounded dark confirmation only.
        [DllImport("winmm.dll")] internal static extern uint timeBeginPeriod(uint period);
        [DllImport("winmm.dll")] internal static extern uint timeEndPeriod(uint period);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int MessageBox(IntPtr window, string text, string caption, uint type);
        [DllImport("user32.dll")] internal static extern IntPtr MonitorFromRect(ref Rect rect, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
        internal delegate void WinEventProc(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint thread, uint time);
        [DllImport("user32.dll")] internal static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc callback, uint processId, uint threadId, uint flags);
        [DllImport("user32.dll")] internal static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("gdi32.dll")] internal static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] internal static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] internal static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
        [DllImport("gdi32.dll")] internal static extern bool DeleteObject(IntPtr value);
        [DllImport("gdi32.dll")] internal static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapInfo info, uint usage, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("gdi32.dll")] internal static extern bool BitBlt(IntPtr target, int x, int y, int width, int height, IntPtr source, int sourceX, int sourceY, uint operation);
        [DllImport("dwmapi.dll")] internal static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
        // Returns after the next composition of the desktop: one step per displayed frame.
        [DllImport("dwmapi.dll")] internal static extern int DwmFlush();
        [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect value, int size);
        [DllImport("user32.dll")] internal static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("shcore.dll")] internal static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
        [DllImport("wintrust.dll", ExactSpelling = true, CharSet = CharSet.Unicode)] static extern int WinVerifyTrust(IntPtr window, Guid action, IntPtr data);

        [StructLayout(LayoutKind.Sequential)] internal struct Rect { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] internal struct PointI { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] internal struct WindowPlacement {
            public int Length, Flags, Show;
            public PointI Minimum, Maximum;
            public Rect Normal;
            internal static WindowPlacement Empty() { return new WindowPlacement { Length = Marshal.SizeOf(typeof(WindowPlacement)) }; }
        }
        [StructLayout(LayoutKind.Sequential)] internal struct SizeI { public int Width, Height; }
        [StructLayout(LayoutKind.Sequential)] internal struct Blend { public byte Operation, Flags, SourceConstantAlpha, AlphaFormat; }
        [StructLayout(LayoutKind.Sequential)] internal struct BitmapInfo { public int Size, Width, Height; public short Planes, BitCount; public int Compression, SizeImage, XPixelsPerMeter, YPixelsPerMeter, ColorsUsed, ColorsImportant, Colors; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] internal struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
        [StructLayout(LayoutKind.Sequential)] internal struct FileInformation {
            public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint VolumeSerial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct TrustFile { public uint Size; public string Path; public IntPtr Handle; public IntPtr KnownSubject; }
        [StructLayout(LayoutKind.Sequential)] struct TrustData {
            public uint Size; public IntPtr Policy, Sip; public uint UI, Revocation, Choice; public IntPtr File;
            public uint StateAction; public IntPtr State, Url; public uint Flags, UIContext;
        }

        internal static void VerifySignature(string path, string signer) {
            var file = new TrustFile { Size = (uint)Marshal.SizeOf(typeof(TrustFile)), Path = path };
            IntPtr filePointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(TrustFile)));
            IntPtr dataPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(TrustData)));
            bool fileWritten = false;
            var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
            try {
                Marshal.StructureToPtr(file, filePointer, false); fileWritten = true;
                var data = new TrustData { Size = (uint)Marshal.SizeOf(typeof(TrustData)), UI = 2, Choice = 1, File = filePointer, StateAction = 1 };
                Marshal.StructureToPtr(data, dataPointer, false);
                int result = WinVerifyTrust(IntPtr.Zero, action, dataPointer);
                data = (TrustData)Marshal.PtrToStructure(dataPointer, typeof(TrustData));
                data.StateAction = 2;
                Marshal.StructureToPtr(data, dataPointer, false);
                WinVerifyTrust(IntPtr.Zero, action, dataPointer);
                if (result != 0) throw new InvalidOperationException("The application executable signature is not valid (" + result.ToString("x8") + ").");
                using (var certificate = new X509Certificate2(X509Certificate.CreateFromSignedFile(path))) {
                    if (certificate.Subject.IndexOf(signer, StringComparison.OrdinalIgnoreCase) < 0) throw new InvalidOperationException("The application is not signed by " + signer + ".");
                }
            } finally {
                if (fileWritten) Marshal.DestroyStructure(filePointer, typeof(TrustFile));
                Marshal.FreeHGlobal(filePointer); Marshal.FreeHGlobal(dataPointer);
            }
        }

        internal static string PackagePath(string fullName) {
            uint length = 0;
            int result = GetPackagePathByFullName(fullName, ref length, null);
            if (result != 122 || length == 0) throw new InvalidOperationException("The registered package path is unavailable.");
            var path = new StringBuilder((int)length);
            if (GetPackagePathByFullName(fullName, ref length, path) != 0) throw new InvalidOperationException("Could not read the registered package path.");
            return path.ToString();
        }

        internal static string[] Packages(string family) {
            uint count = 0, length = 0;
            int result = GetPackagesByPackageFamily(family, ref count, IntPtr.Zero, ref length, IntPtr.Zero);
            if (result == 0 && count == 0) return new string[0];
            if (result != 122 || count == 0 || count > 256 || length > 1048576) throw new InvalidOperationException("Could not enumerate the registered app packages.");
            IntPtr names = Marshal.AllocHGlobal(checked((int)count * IntPtr.Size));
            IntPtr buffer = Marshal.AllocHGlobal(checked((int)length * 2));
            try {
                if (GetPackagesByPackageFamily(family, ref count, names, ref length, buffer) != 0) throw new InvalidOperationException("The app registration changed during discovery. Retry the launcher.");
                var packages = new string[count];
                for (int i = 0; i < count; i++) packages[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(names, i * IntPtr.Size));
                return packages;
            } finally { Marshal.FreeHGlobal(names); Marshal.FreeHGlobal(buffer); }
        }

        // Visible bounds without invisible resize borders, so the cover never paints outside the window.
        internal static bool FrameBounds(IntPtr window, out Rect rect) {
            if (DwmGetWindowAttribute(window, 9, out rect, Marshal.SizeOf(typeof(Rect))) == 0 && rect.Right > rect.Left && rect.Bottom > rect.Top) return true;
            return GetWindowRect(window, out rect);
        }
    }
}
