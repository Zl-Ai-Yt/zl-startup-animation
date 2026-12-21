// Optional integration for a newly built host. No commands, release text or
// external URLs are accepted over the private update-notice pipe.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace ZLPreludeWindows {
    sealed partial class HostContext {
        NotifyIcon updateIcon;
        System.Windows.Forms.Timer updateTimer;
        long lastUpdateNoticeMs = -60000;

        internal static bool IsUpdateNotice(string version, string level) {
            return version != null && version.Length <= 29 &&
                Regex.IsMatch(version, @"\A(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}\z", RegexOptions.CultureInvariant) &&
                (level == "normal" || level == "important" || level == "mandatory");
        }

        Dictionary<string, object> HandleUpdateNotice(Dictionary<string, object> request) {
            string version = GetString(request, "version"), level = GetString(request, "level");
            if (request.Count != 8 || !IsUpdateNotice(version, level))
                throw new InvalidOperationException("Invalid version notice.");
            var response = new Dictionary<string, object>();
            long now = Now();
            if (now - lastUpdateNoticeMs < 60000) {
                response.Add("accepted", false);
                return response;
            }
            lastUpdateNoticeMs = now;
            ui.Post(_ => ShowUpdateNotice(version, level), null);
            response.Add("accepted", true);
            return response;
        }

        void CloseUpdateNotice() {
            var timer = updateTimer;
            var icon = updateIcon;
            updateTimer = null;
            updateIcon = null;
            try { if (timer != null) { timer.Stop(); timer.Dispose(); } } catch (Exception) { }
            try { if (icon != null) { icon.Visible = false; icon.Dispose(); } } catch (Exception) { }
        }

        void ShowUpdateNotice(string version, string level) {
            if (workerDone || handedOff || !IsUpdateNotice(version, level)) return;
            CloseUpdateNotice();
            try {
                var icon = updateIcon = new NotifyIcon();
                var timer = updateTimer = new System.Windows.Forms.Timer();
                timer.Interval = 12000;
                timer.Tick += (s, e) => { if (timer == updateTimer) CloseUpdateNotice(); };
                icon.Icon = System.Drawing.SystemIcons.Information;
                icon.Text = "ZL-Prelude";
                icon.BalloonTipIcon = ToolTipIcon.Info;
                icon.BalloonTipTitle = level == "normal" ? "ZL-Prelude 有新版本" : level == "important" ? "ZL-Prelude 重要更新" : "ZL-Prelude 需要更新";
                icon.BalloonTipText = "发现 v" + version + "。点击进入更新中心。";
                icon.BalloonTipClicked += (s, e) => {
                    if (icon != updateIcon || workerDone) return;
                    CloseUpdateNotice();
                    OpenUpdatesFromSession();
                };
                icon.Visible = true;
                timer.Start();
                icon.ShowBalloonTip(10000);
            } catch (Exception) { CloseUpdateNotice(); }
        }

        long lastCenterMs = -3000;
        bool OpenUpdatesFromSession() {
            lock (gate) {
                long now = Now();
                if (workerDone || handedOff || now - lastCenterMs < 3000) return false;
                lastCenterMs = now;
            }
            try {
                var launch = new ProcessStartInfo(SafePath(Application.ExecutablePath, true), "--updates") {
                    UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = options.Root
                };
                using (var process = Process.Start(launch)) { return process != null; }
            } catch { return false; }
        }

        sealed class StartupOffer {
            internal bool Scene;
            internal string Version, Id;
            internal string Identity;
            internal long Until;
            internal static StartupOffer Parse(string text) {
                if (text == null || text.Length > 112) return null;
                var parts = text.Split(':');
                if ((parts.Length != 2 && parts.Length != 4) || parts[0] != "ZL4" ||
                    (parts[1] != "enhancement" && parts[1] != "scene")) return null;
                var offer = new StartupOffer { Scene = parts[1] == "scene" };
                if (parts.Length == 4) {
                    if (!IsUpdateNotice(parts[2], "mandatory") ||
                        !Regex.IsMatch(parts[3], @"\A[a-f0-9]{64}\z", RegexOptions.CultureInvariant)) return null;
                    offer.Version = parts[2];
                    offer.Id = parts[3];
                }
                return offer;
            }
        }

        // A process launched from PATH or with a Node preload is not a verifier.
        ProcessStartInfo UpdateNode(string script, string arguments, bool offline) {
            string node = SafePath(target.Node, true);
            if (!node.StartsWith(Path.GetDirectoryName(target.Executable).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(Path.GetFileName(node), "node.exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Unexpected bundled Node.");
            var info = new ProcessStartInfo(node, Quote(SafePath(script, true)) + " " + arguments) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = options.Root,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = offline
            };
            var env = info.EnvironmentVariables;
            env.Clear();
            env["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            env["TEMP"] = runtimeDirectory;
            env["TMP"] = runtimeDirectory;
            if (!offline) {
                env["WINDIR"] = env["SystemRoot"];
                env["PATH"] = Environment.SystemDirectory + ";" + env["SystemRoot"];
                env["ComSpec"] = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                env["ProgramFiles"] = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                env["ProgramFiles(x86)"] = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
                env["USERPROFILE"] = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                env["LOCALAPPDATA"] = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                env["APPDATA"] = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            }
            return info;
        }

        enum GateDecision { Normal, Paused, Unavailable }

        // Only the offline verifier makes a decision. A refresh completion is
        // just a hint to read committed state, including when the editor won
        // the state lock. Never join the network worker on the launch thread.
        readonly object startupUpdates = new object();
        bool refreshStarted, refreshFinished, refreshFailed, startupReleased, scenePaused;
        string presentedScene;

        void BeginStartupRefresh() {
            try {
                var info = UpdateNode(Path.Combine(options.Root, "extension", "update", "guards.mjs"), "--startup-refresh", false);
                info.RedirectStandardError = true;
                refreshStarted = true;
                Mark("updateDispatchedMs");
                Task.Run(() => {
                    bool ok = false;
                    FileStream lease = null;
                    try {
                        if (SessionBlocked(out lease)) return;
                        using (var child = Process.Start(info)) {
                            child.StandardInput.Close();
                            // No pipe data is trusted. The service bounds network
                            // and lock time. Do not kill a writer mid-commit.
                            child.BeginOutputReadLine();
                            child.BeginErrorReadLine();
                            ok = child.WaitForExit(18000) && child.ExitCode == 0;
                        }
                    } catch (Exception) { }
                    finally {
                        if (lease != null) lease.Dispose();
                        bool late;
                        lock (startupUpdates) {
                            refreshFinished = true;
                            refreshFailed = !ok;
                            late = startupReleased;
                        }
                        Mark(ok ? "updateWorkerDoneMs" : "updateWorkerFailedMs");
                        if (late) lock (runnerWriteGate) {
                            if (runnerWriter != null) PushEvent("update-checked", new Dictionary<string, object> { { "ok", ok } });
                        }
                    }
                });
            } catch (Exception) { refreshStarted = false; Mark("updateDispatchFailedMs"); }
        }

        // A change invalidates a read, it can never grant a pause. The final
        // observation of the atomically replaced primary is the cutoff even
        // if the worker's process-exit notification is still in transit.
        static string UpdateIdentity(string path) {
            try {
                using (var f = new FileStream(SafePath(path, false), FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete)) {
                    Native.FileInformation info;
                    if (!Native.GetFileInformationByHandle(f.SafeFileHandle, out info))
                        throw new IOException("Update identity unavailable");
                    return info.VolumeSerial + ":" + info.IndexHigh + ":" + info.IndexLow + ":" +
                        info.Written.dwHighDateTime + ":" + info.Written.dwLowDateTime;
                }
            } catch (FileNotFoundException) { return "-"; }
            catch (DirectoryNotFoundException) { return "-"; }
        }
        string UpdateStamp() {
            var folder = Path.Combine(options.Root, "Windows", "updates");
            return UpdateIdentity(Path.Combine(folder, "safety.json")) + "/" +
                UpdateIdentity(Path.Combine(folder, "status.json"));
        }

        GateDecision DecideStartup(bool continuedScene, out StartupOffer offer) {
            offer = null;
            try {
                for (int i = 0; i < 3; ++i) {
                    string before = UpdateStamp();
                    var decision = ReadStartupGate(out offer);
                    lock (startupUpdates) {
                        if (before != UpdateStamp() || (offer != null && Native.EpochMs() >= offer.Until)) continue;
                        if (decision == GateDecision.Normal ||
                            (decision == GateDecision.Paused && continuedScene && offer.Scene)) {
                            scenePaused = decision == GateDecision.Paused;
                            presentedScene = scenePaused ? offer.Identity : null;
                            startupReleased = true;
                            Mark("startupReleasedMs");
                            offer = null;
                            return GateDecision.Normal;
                        }
                        return decision;
                    }
                }
            } catch (Exception) { }
            offer = null;
            return GateDecision.Unavailable;
        }

        // A verifier which could not evaluate the cache is not equivalent to one
        // which completed its checks and found no applicable, signed pause.
        static GateDecision ClassifyGate(string text, out StartupOffer offer) {
            offer = StartupOffer.Parse(text);
            if (offer != null) return GateDecision.Paused;
            return text == "ZL4:normal" ? GateDecision.Normal : GateDecision.Unavailable;
        }

        bool HasUpdateCache() {
            string path = SafePath(Path.Combine(options.Root, "Windows", "updates", "status.json"), false);
            // File.Exists hides access and I/O errors. A known absence is normal,
            // but an unreadable path is not a positive decision.
            try {
                if ((File.GetAttributes(path) & FileAttributes.Directory) != 0)
                    throw new InvalidOperationException(VerifierUnavailableMessage);
                return true;
            } catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
        }

        // Keep this check offline, bounded and local to the validated package.
        GateDecision ReadStartupGate(out StartupOffer offer) {
            offer = null;
#if ZL_VERIFIED_UPDATE_GATE
            try {
                if (!HasUpdateCache()) return GateDecision.Normal;
                if (target == null || target.Node == null) return GateDecision.Unavailable;
                var input = UpdateNode(Path.Combine(options.Root, "extension", "update", "guards.mjs"), "--startup-decision", true);
                return ReadGateChild(input, out offer);
            } catch (Exception) { return GateDecision.Unavailable; }
#else
            return GateDecision.Normal;
#endif
        }

        static GateDecision ReadGateChild(ProcessStartInfo input, out StartupOffer offer) {
            offer = null;
            var timer = Stopwatch.StartNew();
            try {
                using (var helper = Process.Start(input)) {
                    try {
                        helper.StandardInput.Close();
                        var output = new char[195]; // bounded offer, identity and deadline, plus sentinel
                        var error = new char[1];
                        var readOutput = helper.StandardOutput.ReadBlockAsync(output, 0, output.Length);
                        var readError = helper.StandardError.ReadBlockAsync(error, 0, error.Length);
                        if (!helper.WaitForExit(RemainingGateTime(timer)) || helper.ExitCode != 0) return GateDecision.Unavailable;
                        if (!Task.WaitAll(new Task[] { readOutput, readError }, RemainingGateTime(timer))) return GateDecision.Unavailable;
                        if (readError.Result != 0 || readOutput.Result == output.Length) return GateDecision.Unavailable;
                        string response = new string(output, 0, readOutput.Result);
                        if (response == "ZL4:normal") return GateDecision.Normal;
                        var fields = response.Split('|');
                        long until;
                        if (fields.Length != 3 || !Regex.IsMatch(fields[1], @"\A[a-f0-9]{64}\z") ||
                            !Regex.IsMatch(fields[2], @"\A[1-9][0-9]{0,15}\z") ||
                            !long.TryParse(fields[2], out until) ||
                            ClassifyGate(fields[0], out offer) != GateDecision.Paused) return GateDecision.Unavailable;
                        offer.Identity = fields[1];
                        offer.Until = until;
                        return GateDecision.Paused;
                    } finally {
                        // This disposable verifier is the only process subject to termination.
                        if (!helper.HasExited) try { helper.Kill(); } catch (Exception) { }
                    }
                }
            } catch (Exception) { return GateDecision.Unavailable; }
        }

        static int RemainingGateTime(Stopwatch timer) {
            // A signed offer also runs the bounded 4500 ms location check.
            return (int)Math.Max(0L, 1500L + 4500L - timer.ElapsedMilliseconds);
        }

        const string VerifierUnavailableMessage = "暂时无法完成本机更新状态检查。可以先使用原版 ChatGPT，再从设置重试检查。";
        const string SuspendedMessage = "启动增强已暂停。请运行“修改图片配置.bat”查看更新，或通过“删除动画.bat”恢复原版入口。";
    }
}
