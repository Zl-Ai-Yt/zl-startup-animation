// Registered (MSIX) application activation through IApplicationActivationManager.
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

[ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IWindowsBootApplicationActivationManager {
    [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appId, [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
    [PreserveSig] int ActivateForFile([MarshalAs(UnmanagedType.LPWStr)] string appId, IntPtr items, [MarshalAs(UnmanagedType.LPWStr)] string verb, out uint processId);
    [PreserveSig] int ActivateForProtocol([MarshalAs(UnmanagedType.LPWStr)] string appId, IntPtr items, out uint processId);
}

[ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
class WindowsBootApplicationActivationManager { }

public static class WindowsBootInstalledActivation {
    public static uint Launch(string appId, string arguments) {
        var manager = (IWindowsBootApplicationActivationManager)new WindowsBootApplicationActivationManager();
        try {
            uint processId;
            int result = manager.ActivateApplication(appId, arguments, 0, out processId);
            Marshal.ThrowExceptionForHR(result);
            if (processId == 0) throw new InvalidOperationException("ChatGPT activation returned no process ID.");
            return processId;
        } finally { Marshal.ReleaseComObject(manager); }
    }
}
