// Entry point.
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

[assembly: System.Reflection.AssemblyTitle("ZL-Prelude-Windows Launcher")]
[assembly: System.Reflection.AssemblyProduct("ZL-Prelude-Windows")]
[assembly: System.Reflection.AssemblyCompany("Zl-Ai-Yt")]
[assembly: System.Reflection.AssemblyVersion("1.1.1.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.1.1.0")]
[assembly: System.Reflection.AssemblyInformationalVersion("1.1.1")]

namespace ZLPreludeWindows {
    static class Program {
        [STAThread]
        static void Main(string[] args) {
            try {
                try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { Native.SetProcessDPIAware(); }
                EnableJitProfile();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new HostContext(Options.Parse(args)));
            } catch (Exception error) {
                Environment.ExitCode = 1;
                LaunchMessages.Show(error.Message);
            }
        }

        // Multi-core background JIT replays the previous launch's method list. Used only when
        // the project's own runtime cache directory already exists and is not a link.
        static void EnableJitProfile() {
            try {
                string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "Windows", "runtime-temp"));
                if (!Directory.Exists(root) || (File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) return;
                System.Runtime.ProfileOptimization.SetProfileRoot(root);
                System.Runtime.ProfileOptimization.StartProfile("startup-host.jitprofile");
            } catch { }
        }
    }
}
