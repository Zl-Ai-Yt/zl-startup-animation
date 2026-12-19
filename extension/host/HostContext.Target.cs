// 确认安装目录、应用身份和签名缓存。与启动过程共享 HostContext。
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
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
    sealed partial class HostContext {
        string ReadInstallation(out string appId) {
            appId = null;
            string path = SafePath(Path.Combine(options.Root, "Windows", "installation", "state.json"), false);
            if (!File.Exists(path)) throw new InvalidOperationException("动画尚未安装，请先双击“启动动画.bat”。");
            Dictionary<string, object> state;
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                if (stream.Length > 1048576) throw new InvalidOperationException("The animation installation record is too large.");
                using (var reader = new StreamReader(stream, Encoding.UTF8, true)) {
                    try { state = Json.Parse(reader.ReadToEnd()) as Dictionary<string, object>; } catch (FormatException) { state = null; }
                }
            }
            if (state == null || !state.ContainsKey("version") || !(state["version"] is int) || (int)state["version"] != 1 ||
                !state.ContainsKey("active") || !(state["active"] is bool) || !(bool)state["active"] ||
                !string.Equals(GetString(state, "packageRoot"), options.Root, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("安装记录无效或动画目录已移动，请先在原目录运行“删除动画.bat”，再重新安装。");
            object value;
            var record = state.TryGetValue("target", out value) ? value as Dictionary<string, object> : null;
            if (record == null) throw new InvalidOperationException("Invalid installed animation target.");
            // Windows-only build: only the registered ChatGPT desktop app is supported.
            string mode = GetString(record, "mode");
            if (mode != "installed") throw new InvalidOperationException("此版本只支持已安装的 Windows 版 ChatGPT。请先运行“删除动画.bat”，再运行“启动动画.bat”重新安装。");
            appId = GetString(record, "appId");
            if (string.IsNullOrWhiteSpace(appId)) throw new InvalidOperationException("The installed animation has no application ID.");
            return mode;
        }

        // Package identity, executable, product name, signer and Node path come from app-profile.json.
        Target Discover(string runtime, bool requireNode = true) {
            var targets = new List<Target>();
            foreach (string package in Native.Packages(profile.PackageFamily)) {
                string root = SafePath(Native.PackagePath(package), true);
                string manifest = SafePath(Path.Combine(root, "AppxManifest.xml"), true);
                var document = new XmlDocument { XmlResolver = null };
                document.Load(manifest);
                XmlNode identity = document.SelectSingleNode("/*[local-name()='Package']/*[local-name()='Identity']");
                if (identity == null || identity.Attributes["Name"] == null || identity.Attributes["Name"].Value != profile.PackageName) continue;
                foreach (XmlNode application in document.SelectNodes("/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']")) {
                    if (application.Attributes["Executable"] == null || application.Attributes["Id"] == null) continue;
                    string relative = application.Attributes["Executable"].Value;
                    if (!string.Equals(Path.GetFileName(relative), profile.Executable, StringComparison.OrdinalIgnoreCase) || Path.IsPathRooted(relative)) continue;
                    string executable = SafePath(Path.Combine(root, relative), true);
                    if (!executable.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("The registered executable is outside its package.");
                    targets.Add(new Target { Executable = executable, AppId = profile.PackageFamily + "!" + application.Attributes["Id"].Value, Package = package, Version = identity.Attributes["Version"].Value });
                }
            }
            if (targets.Count == 0) throw new InvalidOperationException("No registered " + profile.DisplayName + " application was found.");
            targets.Sort((left, right) => new Version(right.Version).CompareTo(new Version(left.Version)));
            Target selected = targets[0];
            Mark("packageDiscoveredMs");
            if (FileVersionInfo.GetVersionInfo(selected.Executable).ProductName != profile.ProductName) throw new InvalidOperationException("The selected application is not " + profile.DisplayName + ".");
            // The handle keeps the verified file from being replaced until the app is activated.
            selected.IdentityHandle = new FileStream(selected.Executable, FileMode.Open, FileAccess.Read, FileShare.Read);
            try {
                if (SignatureCached(runtime, selected)) Mark("signatureCachedMs");
                else { Native.VerifySignature(selected.Executable, profile.Signer); Mark("signatureVerifiedMs"); CacheSignature(runtime, selected); }
                var node = SafePath(Path.Combine(Path.GetDirectoryName(selected.Executable), profile.NodeRelativePath), requireNode);
                if (File.Exists(node)) selected.Node = node;
                else if (requireNode) throw new FileNotFoundException("The installed ChatGPT does not have the required bundled Node.");
                selected.Running = Running(selected.Executable);
                Mark("runningCheckedMs");
                return selected;
            } catch { selected.IdentityHandle.Dispose(); throw; }
        }

        // A successful Authenticode check is reused only for the very same immutable file:
        // same registered package, path, volume, file index, size and timestamps, observed
        // through the handle that also blocks replacement until ChatGPT has been activated.
        static string Identity(Target selected) {
            Native.FileInformation info;
            if (!Native.GetFileInformationByHandle(selected.IdentityHandle.SafeFileHandle, out info)) return null;
            return string.Join("|", new[] {
                selected.Package, selected.Executable.ToLowerInvariant(), info.VolumeSerial.ToString(), info.IndexHigh + ":" + info.IndexLow,
                info.SizeHigh + ":" + info.SizeLow, info.Created.dwHighDateTime + ":" + info.Created.dwLowDateTime, info.Written.dwHighDateTime + ":" + info.Written.dwLowDateTime
            });
        }

        static bool SignatureCached(string runtime, Target selected) {
            try {
                string path = Path.Combine(runtime, "signature-cache.json");
                if (!File.Exists(path) || new FileInfo(path).Length > 4096) return false;
                var values = Json.Parse(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                string identity = Identity(selected);
                return values != null && identity != null && values.ContainsKey("version") && values["version"] is int && (int)values["version"] == 1 &&
                    string.Equals(GetString(values, "identity"), identity, StringComparison.Ordinal);
            } catch { return false; }
        }

        static void CacheSignature(string runtime, Target selected) {
            try {
                string identity = Identity(selected);
                if (identity == null) return;
                string path = Path.Combine(runtime, "signature-cache.json"), temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                var values = new Dictionary<string, object>();
                values["version"] = 1; values["identity"] = identity;
                File.WriteAllText(temporary, Json.Write(values), new UTF8Encoding(false));
                if (File.Exists(path)) File.Replace(temporary, path, null); else File.Move(temporary, path);
            } catch { }
        }

        internal static string SafePath(string path, bool mustExist) {
            string full = Path.GetFullPath(path);
            if (full.Length < 3 || full[1] != ':' || full[2] != '\\') throw new InvalidOperationException("Only local Windows paths are supported.");
            string current = full;
            while (!string.IsNullOrEmpty(current)) {
                try {
                    if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException("Linked paths are not supported: " + current);
                } catch (FileNotFoundException) { if (mustExist && current == full) throw; }
                catch (DirectoryNotFoundException) { if (mustExist && current == full) throw; }
                string parent = Path.GetDirectoryName(current.TrimEnd('\\'));
                if (parent == current) break;
                current = parent;
            }
            return full;
        }
    }
}
