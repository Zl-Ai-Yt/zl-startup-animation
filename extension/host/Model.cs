// Verified target application and command-line options.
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
    sealed class Target {
        public string Executable, Node, AppId, Package, Version, NodeVersion;
        internal bool SharedLegacy, FreshSignature;
        public object[] Running;
        public FileStream IdentityHandle;
        internal Dictionary<string, object> Record() {
            var record = new Dictionary<string, object>();
            record.Add("mode", "installed"); record.Add("executable", Executable); record.Add("nodePath", Node); record.Add("node", NodeVersion);
            record.Add("appId", AppId); record.Add("package", Package); record.Add("version", Version); record.Add("running", Running);
            return record;
        }
    }

    sealed class Options {
        public bool Check, SelfTest, CoverTest, InstalledEntry, Plain, Cover = true;
        public string Report, Root;
        // "settings", "updates" or "preview": start that Node tool instead of the app.
        public string Editor;
        internal static Options Parse(string[] args) {
            var options = new Options { Root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), "..")) };
            for (int i = 0; i < args.Length; i++) {
                switch (args[i]) {
                    case "--check-only": options.Check = true; break;
                    case "--self-test": options.SelfTest = true; break;
                    case "--cover-test": options.CoverTest = true; break;
                    case "--no-native-cover": options.Cover = false; break;
                    case "--native-cover": options.Cover = true; break;
                    case "--installed-entry": options.InstalledEntry = true; break;
                    case "--plain":
                        if (options.Plain) throw new ArgumentException("Duplicate plain mode.");
                        options.Plain = true; break;
                    case "--updates": case "--settings": case "--preview":
                        if (options.Editor != null) throw new ArgumentException("Select only one editor mode.");
                        options.Editor = args[i].Substring(2); break;
                    case "--report":
                        if (++i >= args.Length) throw new ArgumentException("--report needs a path.");
                        options.Report = Path.GetFullPath(args[i]); break;
                    default: throw new ArgumentException("Unknown argument: " + args[i]);
                }
            }
            if ((options.Check ? 1 : 0) + (options.SelfTest ? 1 : 0) + (options.CoverTest ? 1 : 0) > 1) throw new ArgumentException("Select only one diagnostic mode.");
            if (options.Plain) {
                if (options.Editor != null || options.Check || options.SelfTest || options.CoverTest || options.InstalledEntry)
                    throw new ArgumentException("Plain mode cannot be combined with other modes.");
                options.Cover = false;
            }
            if (options.Editor != null) {
                if (options.Check || options.SelfTest || options.CoverTest || options.InstalledEntry) throw new ArgumentException("Editor modes cannot be combined with launch or diagnostic modes.");
                options.Cover = false;
            }
            return options;
        }
    }
}
