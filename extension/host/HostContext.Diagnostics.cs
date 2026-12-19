// Diagnostic report and self-test.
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
    sealed partial class HostContext {
        // ---- Report ----------------------------------------------------------------------

        void WriteReport() {
            // Every launch leaves its timings and window trace in runtime-temp\last-launch.json
            // (replaced each time), so "what happened on that start" can be answered later
            // without reproducing it. --report writes the same record to a chosen path.
            if (options.Report == null) {
                if (runtimeDirectory == null || launchPid <= 0 || options.CoverTest) return;
                try {
                    lock (gate) {
                        timings["exitCode"] = resultCode;
                        timings["totalMs"] = Math.Round(clock.Elapsed.TotalMilliseconds, 3);
                        timings["writtenAt"] = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
                        if (failure != null) timings["error"] = failure;
                        File.WriteAllText(Path.Combine(runtimeDirectory, "last-launch.json"), Json.Write(timings), new UTF8Encoding(false));
                    }
                } catch (Exception) { }
                return;
            }
            string path = SafePath(options.Report, false);
            if (!path.StartsWith(options.Root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Diagnostic reports must remain in the animation project.");
            lock (gate) {
                timings["exitCode"] = resultCode;
                timings["totalMs"] = Math.Round(clock.Elapsed.TotalMilliseconds, 3);
                if (failure != null) timings["error"] = failure;
                using (var stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read))
                using (var writer = new StreamWriter(stream, new UTF8Encoding(false))) writer.Write(Json.Write(timings));
            }
        }

        static void TestMainEntry() {
            const string main = "<Application Id='App' Executable='app/ChatGPT.exe'/>";
            const string other = "<Application Id='Skydive' Executable='app/ChatGPT.exe' u:Parameters='--open-skydive'/>";
            const string prefix = "<Package xmlns='urn:msix' xmlns:u='urn:uap10'><Applications>";
            const string suffix = "</Applications></Package>";
            var document = new XmlDocument { XmlResolver = null };
            bool shared;
            foreach (string xml in new[] { main + other, other + main, main }) {
                document.LoadXml(prefix + xml + suffix);
                if (MainExecutable(document, "ChatGPT.exe", out shared) != @"app\ChatGPT.exe" || shared != xml.Contains(other))
                    throw new Exception("ChatGPT 主入口顺序测试失败。");
            }
            foreach (string xml in new[] { other, main + main, main.Replace("'App'", "'app'"),
                main.Replace("app/", "../"), main.Replace("ChatGPT.exe", "Other.exe"), other.Replace("'Skydive'", "'App'") }) {
                document.LoadXml(prefix + xml + suffix);
                try { MainExecutable(document, "ChatGPT.exe", out shared); }
                catch (InvalidOperationException e) { if (e.Message == MissingMain) continue; throw; }
                throw new Exception("错误接受了缺失、重复或无效的 ChatGPT 主入口。");
            }
            document.LoadXml(prefix + main + other.Replace("app/", "elsewhere/") + suffix);
            MainExecutable(document, "ChatGPT.exe", out shared);
            if (shared) throw new Exception("不同路径的旧入口不能迁移。");
        }

        void SelfTest() {
            TestMainEntry();
            Mark("mainEntryTestsPassedMs");
            if (LaunchMessages.Describe("ChatGPT is already running.").IndexOf("正在运行", StringComparison.Ordinal) < 0)
                throw new Exception("启动消息映射失败。");
            if (Quote("C:\\one two\\") != "\"C:\\one two\\\\\"") throw new Exception("Argument quoting regression.");
            bool rejected = false;
            try { Quote("bad\"argument"); } catch (ArgumentException) { rejected = true; }
            if (!rejected) throw new Exception("Unsafe argument was accepted.");
            if (ReadBoundedLine(new StringReader("one\r\ntwo"), 4) != "one") throw new Exception("Pipe line decoding failed.");
            // The cover's mark: halves round up like the page's layout (886, not the even 885
            // or 884), and it keeps its place while the window's centre moves a few pixels.
            if (BrandMark.Origin(1855, 1.5f) != 886 || BrandMark.Origin(1853, 1.5f) != 885 || BrandMark.Origin(1347, 1.5f) != 632 || BrandMark.Origin(1280, 1f) != 612)
                throw new Exception("Cover mark placement regression.");
            if (!CoverWindow.KeepsMark(1371, 686, 1369, 684) || CoverWindow.KeepsMark(1376, 686, 1371, 686) || CoverWindow.KeepsMark(1371, 680, 1371, 686))
                throw new Exception("Cover mark hold regression.");
            var parsed = Json.Parse((char)0xFEFF + "{ \"version\":  1, \"active\": true, \"list\": [1, -2.5e3, null, \"x\\u0027\\n\"], \"empty\": {} }") as Dictionary<string, object>;
            var list = parsed == null ? null : parsed["list"] as object[];
            if (parsed == null || !(parsed["version"] is int) || (int)parsed["version"] != 1 || !(parsed["active"] is bool) || !(bool)parsed["active"] ||
                list == null || list.Length != 4 || !(list[0] is int) || !(list[1] is double) || (double)list[1] != -2500 || list[2] != null || (string)list[3] != "x'\n" ||
                !(parsed["empty"] is Dictionary<string, object>)) throw new Exception("JSON reading regression.");
            var sample = new Dictionary<string, object>();
            sample["text"] = "q\"\\" + (char)0x2028 + "\u0001"; sample["real"] = 1.5; sample["whole"] = 7; sample["flag"] = false; sample["items"] = new object[] { 1, "a", null };
            var copy = Json.Parse(Json.Write(sample)) as Dictionary<string, object>;
            if (copy == null || (string)copy["text"] != (string)sample["text"] || (double)copy["real"] != 1.5 || (int)copy["whole"] != 7 || (bool)copy["flag"] ||
                ((object[])copy["items"]).Length != 3 || Json.Write(sample).IndexOf((char)0x2028) >= 0) throw new Exception("JSON writing regression.");
            foreach (string invalid in new[] { "{\"a\":1} x", "{\"a\":}", "[1,]", "{'a':1}", "\"open", "{\"a\":01x}" }) {
                rejected = false;
                try { Json.Parse(invalid); } catch (FormatException) { rejected = true; }
                if (!rejected) throw new Exception("Invalid JSON was accepted: " + invalid);
            }
            rejected = false;
            try { ReadBoundedLine(new StringReader("12345\n"), 4); } catch (InvalidOperationException) { rejected = true; }
            if (!rejected) throw new Exception("Oversized pipe message was accepted.");
            var loopback = new TcpListener(IPAddress.Loopback, 0);
            loopback.Start();
            try {
                int port = ((IPEndPoint)loopback.LocalEndpoint).Port;
                if (Listeners(port, Application.ExecutablePath).Length != 1) throw new Exception("Native listener ownership inspection failed.");
                rejected = false;
                try { Listeners(port, Application.ExecutablePath + ".wrong"); } catch (InvalidOperationException) { rejected = true; }
                if (!rejected) throw new Exception("A mismatched listener owner was accepted.");
            } finally { loopback.Stop(); }
            var wildcard = new TcpListener(IPAddress.Any, 0);
            wildcard.Start();
            try {
                rejected = false;
                try { Listeners(((IPEndPoint)wildcard.LocalEndpoint).Port, Application.ExecutablePath); } catch (InvalidOperationException) { rejected = true; }
                if (!rejected) throw new Exception("A wildcard listener was accepted.");
            } finally { wildcard.Stop(); }
            var first = new TcpListener(IPAddress.Loopback, 0);
            first.Start();
            try {
                var second = new TcpListener(IPAddress.IPv6Loopback, ((IPEndPoint)first.LocalEndpoint).Port);
                second.Server.DualMode = false;
                second.Start();
                try {
                    rejected = false;
                    try { Listeners(((IPEndPoint)first.LocalEndpoint).Port, Application.ExecutablePath); } catch (InvalidOperationException) { rejected = true; }
                    if (!rejected) throw new Exception("A same-port IPv6 listener was accepted.");
                } finally { second.Stop(); }
            } finally { first.Stop(); }
            const string profileJson = "{\"version\":1,\"displayName\":\"App\",\"package\":{\"name\":\"N\",\"family\":\"N_1\",\"executable\":\"App.exe\",\"productName\":\"P\",\"signer\":\"S\",\"node\":\"%NODE%\"}}";
            var good = AppProfile.Parse(profileJson.Replace("%NODE%", "resources\\\\node.exe"));
            if (good.Executable != "App.exe" || good.NodeRelativePath != "resources\\node.exe" || good.PackageFamily != "N_1") throw new Exception("App profile reading regression.");
            foreach (string[] bad in new[] {
                new[] { "\"App.exe\"", "\"..\\\\App.exe\"" }, new[] { "\"App.exe\"", "\"C:App.exe\"" },
                new[] { "%NODE%", "..\\\\node.exe" }, new[] { "%NODE%", "C:\\\\node.exe" }, new[] { "%NODE%", "a/../../node.exe" },
                new[] { "\"signer\":\"S\",", "" }, new[] { "\"version\":1", "\"version\":2" } }) {
                rejected = false;
                try { AppProfile.Parse(profileJson.Replace(bad[0], bad[1]).Replace("%NODE%", "node.exe")); } catch (InvalidOperationException) { rejected = true; }
                if (!rejected) throw new Exception("An unsafe app profile was accepted: " + bad[1]);
            }
            var editor = Options.Parse(new[] { "--settings" });
            if (editor.Editor != "settings" || editor.Cover || Options.Parse(new[] { "--preview" }).Editor != "preview") throw new Exception("Editor option regression.");
            foreach (string[] conflict in new[] { new[] { "--settings", "--preview" }, new[] { "--preview", "--installed-entry" }, new[] { "--settings", "--check-only" } }) {
                rejected = false;
                try { Options.Parse(conflict); } catch (ArgumentException) { rejected = true; }
                if (!rejected) throw new Exception("Conflicting options were accepted: " + string.Join(" ", conflict));
            }
            var center = Options.Parse(new[] { "--updates" });
            var plain = Options.Parse(new[] { "--plain" });
            if (center.Editor != "updates" || center.Cover || !plain.Plain || plain.Cover) throw new Exception("Update option regression.");
            foreach (string[] badMode in new[] { new[] { "--plain", "--updates" }, new[] { "--plain", "--installed-entry" },
                    new[] { "--plain", "--self-test" }, new[] { "--updates", "--check-only" }, new[] { "--mandatory-download" } }) {
                rejected = false;
                try { Options.Parse(badMode); } catch (ArgumentException) { rejected = true; }
                if (!rejected) throw new Exception("Conflicting update modes.");
            }
            string offerId = new string('a', 64);
            var pause = StartupOffer.Parse("ZL4:enhancement:1.1.1:" + offerId);
            if (pause == null || pause.Scene || pause.Id != offerId || pause.Version != "1.1.1" ||
                !StartupOffer.Parse("ZL4:scene").Scene || StartupOffer.Parse("ZL4:enhancement").Id != null)
                throw new Exception("Signed pause framing regression.");
            foreach (string malformed in new[] { "ZL4:normal", "ZL4:enhancement:1.1.0:", "ZL4:scene:1.1.0:" + offerId + "\n",
                "ZL4:scene:01.1.0:" + offerId, "ZL4:enhancement:1.1.1:" + offerId + ":extra", "ZL4:enhancement:1.1.1:https://invalid" })
                if (StartupOffer.Parse(malformed) != null) throw new Exception("Malformed update offer was accepted.");
            if (ClassifyGate("ZL4:normal", out pause) != GateDecision.Normal || pause != null ||
                ClassifyGate("ZL4:scene", out pause) != GateDecision.Paused || pause == null || !pause.Scene)
                throw new Exception("Gate frame classification regression.");
            foreach (string invalidGate in new[] { null, "", "ZL4:normal\n", "ZL4:no", "ZL3:normal", "ZL4:enhancement:" })
                if (ClassifyGate(invalidGate, out pause) != GateDecision.Unavailable || pause != null)
                    throw new Exception("A missing or invalid gate result cannot authorize enhancement.");
            Mark("selfTestPassedMs");
        }
    }
}
