// Target-app facts (package identity, signer, bundled Node) read from extension\app-profile.json,
// the same file the Node runner and the PowerShell helpers use.
// Part of the native launcher (startup-host.exe); build with extension\host\build.cmd.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace ZLPreludeWindows {
    sealed class AppProfile {
        internal string DisplayName, PackageName, PackageFamily, Executable, ProductName, Signer, NodeRelativePath;

        internal static AppProfile Load(string root) {
            string path = Path.Combine(root, "extension", "app-profile.json");
            if (!File.Exists(path) || new FileInfo(path).Length > 65536) throw new InvalidOperationException("The app profile (extension\\app-profile.json) is missing.");
            return Parse(File.ReadAllText(path, Encoding.UTF8));
        }

        // Same rules as validateAppProfile in extension\app-profile.mjs (package section).
        internal static AppProfile Parse(string json) {
            var values = Json.Parse(json) as Dictionary<string, object>;
            if (values == null || !(values.ContainsKey("version") && values["version"] is int && (int)values["version"] == 1)) throw new InvalidOperationException("Unsupported app profile.");
            var package = values.ContainsKey("package") ? values["package"] as Dictionary<string, object> : null;
            if (package == null) throw new InvalidOperationException("The app profile has no package section.");
            var profile = new AppProfile {
                DisplayName = Text(values, "displayName"), PackageName = Text(package, "name"), PackageFamily = Text(package, "family"),
                Executable = Text(package, "executable"), ProductName = Text(package, "productName"), Signer = Text(package, "signer"),
                NodeRelativePath = Text(package, "node")
            };
            if (Path.IsPathRooted(profile.Executable) || profile.Executable.IndexOfAny(new[] { '\\', '/', ':' }) >= 0) throw new InvalidOperationException("The app profile executable must be a file name.");
            if (Path.IsPathRooted(profile.NodeRelativePath) || profile.NodeRelativePath.IndexOf(':') >= 0 ||
                Array.IndexOf(profile.NodeRelativePath.Split('\\', '/'), "..") >= 0) throw new InvalidOperationException("The app profile Node path must stay inside the package.");
            return profile;
        }

        static string Text(Dictionary<string, object> values, string key) {
            object value;
            if (!values.TryGetValue(key, out value) || !(value is string) || ((string)value).Length == 0 || ((string)value).Length > 512)
                throw new InvalidOperationException("The app profile is missing " + key + ".");
            return (string)value;
        }
    }
}
