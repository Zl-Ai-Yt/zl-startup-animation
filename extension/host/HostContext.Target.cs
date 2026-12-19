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
        const string OfficialFamily = "OpenAI.Codex_2p2nqsd0c76g0";
        const string MissingMain = "未找到可验证的 ChatGPT 主入口（Manifest Application Id=\"App\"），已停止启动。";

        static Dictionary<string, object> ReadRecord(string path) {
            using (var stream = new FileStream(SafePath(path, true), FileMode.Open, FileAccess.Read, FileShare.Read)) {
                Native.FileInformation info;
                if (!Native.GetFileInformationByHandle(stream.SafeFileHandle, out info) || info.Links != 1 || stream.Length > 1048576)
                    throw new InvalidOperationException("安装记录大小或文件链接异常，已停止。");
                using (var reader = new StreamReader(stream, new UTF8Encoding(false, true), true))
                    return Json.Parse(reader.ReadToEnd()) as Dictionary<string, object>;
            }
        }

        string InstallationPath { get { return Path.Combine(options.Root, "Windows", "installation", "state.json"); } }

        Dictionary<string, object> ReadInstallation(out string appId) {
            if (!File.Exists(SafePath(InstallationPath, false))) throw new InvalidOperationException("动画尚未安装，请先双击“启动动画.bat”。");
            var state = ReadRecord(InstallationPath);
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
            return state;
        }

        // Both entries can point to the same signed file. Only the exact main ID
        // is launchable. The sibling is evidence for migration, never a candidate.
        static string MainExecutable(XmlDocument document, string expected, out bool sharedLegacy) {
            const string apps = "/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']";
            var main = document.SelectNodes(apps + "[@Id='App']");
            if (main.Count != 1) throw new InvalidOperationException(MissingMain);
            var entry = (XmlElement)main[0];
            string relative = entry.GetAttribute("Executable").Replace('/', '\\');
            if (Path.IsPathRooted(relative) || relative.IndexOf(':') >= 0 ||
                !string.Equals(Path.GetFileName(relative), expected, StringComparison.OrdinalIgnoreCase) ||
                Array.IndexOf(relative.Split('\\'), "..") >= 0 ||
                entry.SelectSingleNode("@*[local-name()='Parameters' and contains(.,'--open-skydive')]") != null)
                throw new InvalidOperationException(MissingMain);
            var legacy = document.SelectNodes(apps + "[@Id='Skydive']");
            sharedLegacy = legacy.Count == 1 && string.Equals(((XmlElement)legacy[0]).GetAttribute("Executable").Replace('/', '\\'),
                relative, StringComparison.OrdinalIgnoreCase);
            return relative;
        }

        // Package identity, executable, product name, signer and Node path come from app-profile.json.
        Target Discover(string runtime, bool requireNode = true, bool freshSignature = false) {
            Target selected = null;
            XmlDocument selectedManifest = null;
            string selectedRoot = null;
            foreach (string package in Native.Packages(profile.PackageFamily)) {
                string root = SafePath(Native.PackagePath(package), true);
                string manifest = SafePath(Path.Combine(root, "AppxManifest.xml"), true);
                var document = new XmlDocument { XmlResolver = null };
                document.Load(manifest);
                XmlNode identity = document.SelectSingleNode("/*[local-name()='Package']/*[local-name()='Identity']");
                if (identity == null || identity.Attributes["Name"] == null || identity.Attributes["Name"].Value != profile.PackageName) continue;
                if (document.SelectSingleNode("/*[local-name()='Package']/*[local-name()='Applications']") == null) continue;
                string version = identity.Attributes["Version"].Value;
                if (selected != null && new Version(version).CompareTo(new Version(selected.Version)) <= 0) continue;
                selected = new Target { AppId = profile.PackageFamily + "!App", Package = package, Version = version };
                selectedRoot = root;
                selectedManifest = document;
            }
            if (selected == null) throw new InvalidOperationException(MissingMain);
            string relative = MainExecutable(selectedManifest, profile.Executable, out selected.SharedLegacy);
            selected.Executable = SafePath(Path.Combine(selectedRoot, relative), true);
            if (!selected.Executable.StartsWith(selectedRoot.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The registered executable is outside its package.");
            Mark("packageDiscoveredMs");
            if (FileVersionInfo.GetVersionInfo(selected.Executable).ProductName != profile.ProductName) throw new InvalidOperationException("The selected application is not " + profile.DisplayName + ".");
            // The handle keeps the verified file from being replaced until the app is activated.
            selected.IdentityHandle = new FileStream(selected.Executable, FileMode.Open, FileAccess.Read, FileShare.Read);
            try {
                if (!freshSignature && SignatureCached(runtime, selected)) Mark("signatureCachedMs");
                else {
                    Native.VerifySignature(selected.Executable, profile.Signer);
                    selected.FreshSignature = true;
                    Mark("signatureVerifiedMs");
                    CacheSignature(runtime, selected);
                }
                var node = SafePath(Path.Combine(Path.GetDirectoryName(selected.Executable), profile.NodeRelativePath), requireNode);
                if (File.Exists(node)) selected.Node = node;
                else if (requireNode) throw new FileNotFoundException("The installed ChatGPT does not have the required bundled Node.");
                selected.Running = Running(selected.Executable);
                Mark("runningCheckedMs");
                return selected;
            } catch { selected.IdentityHandle.Dispose(); throw; }
        }

        // Only a fresh discovery of the same registered, signed binary can authorize
        // this one historical alias. An old discovery report is never an authority.
        static bool MatchesLegacy(Dictionary<string, object> record, Target verified) {
            return verified.FreshSignature && verified.SharedLegacy && verified.AppId == OfficialFamily + "!App" &&
                GetString(record, "mode") == "installed" && GetString(record, "appId") == OfficialFamily + "!Skydive" &&
                string.Equals(GetString(record, "executable"), verified.Executable, StringComparison.OrdinalIgnoreCase) &&
                (!record.ContainsKey("package") || GetString(record, "package") == verified.Package) &&
                (!record.ContainsKey("version") || GetString(record, "version") == verified.Version);
        }

        void VerifyLegacyInstallation(Dictionary<string, object> state, bool updating) {
            var record = (Dictionary<string, object>)state["target"];
            Guid id;
            if (profile.PackageName != "OpenAI.Codex" || profile.Signer != "OpenAI" || profile.Executable != "ChatGPT.exe" ||
                !MatchesLegacy(record, target) || !Guid.TryParseExact(GetString(state, "id"), "N", out id))
                throw new InvalidOperationException("安装记录与已验证的 ChatGPT 主入口不匹配，已停止，未迁移记录。");
            // Installer preflight is read-only. Its caller owns the installation
            // lock and checks the snapshot hash before committing the same change.
            lock (gate) timings["legacyTargetVerified"] = true;
            if (options.Check || updating) return;
            string sid;
            using (var user = System.Security.Principal.WindowsIdentity.GetCurrent()) sid = user.User.Value;
            using (var mutex = new Mutex(false, @"Global\ZL-Prelude-Windows-Lifecycle-v1-" + sid)) {
                bool held;
                try { held = mutex.WaitOne(0); } catch (AbandonedMutexException) { held = true; }
                if (!held) throw new InvalidOperationException("安装或更新正在进行，稍后再试。");
                try {
                    string pending = SafePath(Path.Combine(Path.GetDirectoryName(InstallationPath), "pending.json"), false);
                    if (File.Exists(pending) || Directory.Exists(pending) || Json.Write(ReadRecord(InstallationPath)) != Json.Write(state))
                        throw new InvalidOperationException("安装事务未完成或记录已变化，未覆盖。");
                    // Refresh the advisory discovery report first. If interrupted,
                    // the still-legacy state will be reverified on the next launch.
                    RefreshDiscoveryReport();
                    record["appId"] = target.AppId;
                    ReplaceRecord(InstallationPath, state);
                    Mark("installedTargetMigratedMs");
                } finally { mutex.ReleaseMutex(); }
            }
        }

        void RefreshDiscoveryReport() {
            string path = SafePath(Path.Combine(runtimeDirectory, "install-discovery.json"), false);
            if (!File.Exists(path)) return;
            // A malformed optional report must not strand a valid installation.
            try {
                var report = ReadRecord(path);
                object raw;
                if (report == null || !report.TryGetValue("target", out raw) || !(raw is Dictionary<string, object>) ||
                    GetString(report, "product") != "ZL-Prelude-Windows" ||
                    !string.Equals(GetString(report, "packageRoot"), options.Root, StringComparison.OrdinalIgnoreCase) ||
                    !MatchesLegacy((Dictionary<string, object>)raw, target)) return;
            } catch (FormatException) { return; }
              catch (InvalidOperationException) { return; }
              catch (DecoderFallbackException) { return; }
            // Keep historical timings out of the new discovery snapshot.
            var fresh = new Dictionary<string, object>();
            lock (gate) foreach (string key in new[] { "schema", "product", "productVersion", "launcher", "packageRoot",
                "packageDiscoveredMs", "signatureVerifiedMs", "targetVerifiedMs" }) fresh[key] = timings[key];
            fresh["target"] = target.Record();
            fresh["exitCode"] = 0;
            ReplaceRecord(path, fresh);
        }

        static void ReplaceRecord(string path, Dictionary<string, object> data) {
            string tmp = SafePath(path + "." + Guid.NewGuid().ToString("N") + ".tmp", false);
            // Keep the BOM for Windows PowerShell 5.1 and preserve all non-target fields.
            using (var stream = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(true))) {
                writer.Write(Json.Write(data));
                writer.Flush();
                stream.Flush(true);
            }
            File.Replace(tmp, SafePath(path, true), null);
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
