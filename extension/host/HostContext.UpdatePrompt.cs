// A signed, still-active pause affects only ZL-Prelude. Neither ChatGPT nor
// another existing session is stopped. Nothing here downloads or installs code.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace ZLPreludeWindows {
    sealed partial class HostContext {
        const string ManualReleases = "https://github.com/Zl-Ai-Yt/zl-startup-animation/releases";
        const int HandoffMs = 15000, DecisionMs = 20000;

        // Match the updater's per-installation lock. A half-written installation
        // cannot be used to run an enhancement or a second updater. Besides this
        // check, hold a Windows deny-delete/write lease for the life of the session.
        static string TransactionLock(string root) {
            string full = Path.GetFullPath(root).TrimEnd('\\');
            using (var hash = SHA256.Create()) {
                string key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(full.ToUpperInvariant())))
                    .Replace("-", "").Substring(0, 24).ToLowerInvariant();
                return Path.Combine(Path.GetDirectoryName(full), ".zl-prelude-update-" + key, "lock");
            }
        }
        bool SessionBlocked(out FileStream lease) {
            lease = null;
            try {
                string path = SafePath(TransactionLock(options.Root), false);
                if (Directory.Exists(path) || File.Exists(path)) return true;
                string manifest = SafePath(Path.Combine(options.Root, "product-version.json"), false);
                if (File.Exists(manifest)) lease = new FileStream(manifest, FileMode.Open, FileAccess.Read, FileShare.Read);
                return Directory.Exists(path) || File.Exists(path);
            } catch { return true; }
        }

        // A local UI handshake is required before the server may act on a click.
        // Cancel/timeout closes the pipe without the second message. Never
        // interpret child output as a command, file name, URL or display string.
        sealed class CenterHandoff : IDisposable {
            Process process;
            readonly Task<bool> ready;
            internal CenterHandoff(ProcessStartInfo info) {
                process = Process.Start(info);
                if (process == null) throw new InvalidOperationException("Update center unavailable.");
                try {
                    var reader = process.StandardOutput;
                    ready = Task.Run(() => {
                        try {
                            foreach (char c in "ZL4:opened\n") if (reader.Read() != c) return false;
                            return true;
                        }
                        catch { return false; }
                    });
                } catch { Dispose(); throw; }
            }
            internal bool Ready { get { return ready.IsCompleted; } }
            internal bool Wait() { return ready.Wait(HandoffMs) && ready.Result && !process.HasExited; }
            internal bool Confirm() {
                if (!Ready || !ready.Result || process.HasExited) return false;
                byte[] ack = Encoding.ASCII.GetBytes("ZL4:confirm\n");
                // Write raw ASCII and EOF, independent of PowerShell/OEM code page.
                using (var pipe = process.StandardInput.BaseStream) { pipe.Write(ack, 0, ack.Length); }
                return true;
            }
            public void Dispose() {
                if (process == null) return;
                try { process.StandardInput.BaseStream.Close(); } catch { }
                try { process.StandardOutput.Close(); } catch { }
                process.Dispose();
                process = null;
            }
        }
        CenterHandoff OpenCenter(StartupOffer offer) {
            string args = "--updates";
            if (offer != null) {
                if (offer.Id == null) throw new InvalidOperationException("Missing update offer.");
                args += " --mandatory-download " + offer.Id;
            }
            return new CenterHandoff(UpdateNode(Path.Combine(options.Root, "tools", "settings-server.mjs"), args, false));
        }

        void ShowUpdateCenter(string runtime) {
            try {
                target = Discover(runtime);
                using (var center = OpenCenter(null)) {
                    if (center.Wait()) { Mark("updateCenterOpenedMs"); return; }
                }
            } catch { /* the normal settings entry and manual release page remain available */ }
            throw new InvalidOperationException("无法打开更新中心。可运行“修改图片配置.bat”或手动下载：\n" + ManualReleases);
        }

        enum StartupChoice { Plain, Continue, Transferred }
        static Button ChoiceButton(string label) {
            return new Button {
                Text = label, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Padding = new Padding(8, 5, 8, 5), Margin = new Padding(0, 6, 8, 0),
                UseVisualStyleBackColor = true
            };
        }

        // UI thread only. No browser, network, cover or animation runner is
        // started before an explicit click. Ordinary and important notices
        // never reach this dialog. Scene-only suspension keeps image/video mode.
        StartupChoice AskForUpdate(StartupOffer offer) {
            var choice = StartupChoice.Plain;
            CenterHandoff pending = null;
            using (var window = new Form {
                Text = "ZL-Prelude · 更新提示", FormBorderStyle = FormBorderStyle.FixedDialog,
                MinimizeBox = false, MaximizeBox = false, ShowIcon = false, StartPosition = FormStartPosition.CenterScreen,
                Font = SystemFonts.MessageBoxFont, AutoScaleMode = AutoScaleMode.Dpi,
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(20)
            })
            using (var timer = new System.Windows.Forms.Timer { Interval = 100 }) {
                var stack = new TableLayoutPanel {
                    ColumnCount = 1, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Dock = DockStyle.Fill
                };
                var actions = new FlowLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, WrapContents = false };
                var title = new Label {
                    Text = offer.Scene ? "更新后才能继续使用互动场景" : "更新后才能继续使用启动动画和背景",
                    AutoSize = true, Margin = new Padding(3, 0, 3, 10)
                };
                var description = new Label {
                    Text = (offer.Scene ? "图片和视频仍可用。" : "不更新也能使用原版 ChatGPT。") +
                        (target.Running.Length > 0 ? "已打开的窗口不会被关闭或重置。" : "") +
                        (offer.Id != null ? "\n是否现在下载 ZL-Prelude v" + offer.Version + "？安装前会再次确认。" :
                            "\n请在更新中心重新检查，或通过下方仓库手动更新。"),
                    AutoSize = true, Margin = new Padding(3, 0, 3, 10)
                };
                var manual = new LinkLabel { Text = ManualReleases, AutoSize = true, Margin = new Padding(3, 0, 3, 10) };
                var status = new Label { AutoSize = true };
                var download = ChoiceButton(offer.Id == null ? "打开更新中心" : "现在下载更新");
                var plain = ChoiceButton("打开原版 ChatGPT");
                Button keep = offer.Scene ? ChoiceButton("继续使用图片 / 视频") : null;
                var elapsed = Stopwatch.StartNew();
                Action countdown = () => {
                    int left = Math.Max(0, DecisionMs - (int)elapsed.ElapsedMilliseconds + 999) / 1000;
                    status.Text = "未选择时，" + left + " 秒后将" + plain.Text + "。";
                };
                Action failed = () => {
                    if (pending != null) { pending.Dispose(); pending = null; }
                    description.Text = "无法连接更新中心。请重试，或前往下方仓库手动下载。";
                    download.Text = offer.Id == null ? "重试打开更新中心" : "重试下载";
                    download.Enabled = true;
                    manual.Enabled = true;
                    elapsed.Restart();
                    countdown();
                };
                manual.LinkClicked += (s, e) => {
                    try {
                        using (Process.Start(new ProcessStartInfo(ManualReleases) { UseShellExecute = true })) { }
                    } catch { description.Text = "请在浏览器中手动打开下方地址。"; }
                    elapsed.Restart();
                };
                plain.Click += (s, e) => { choice = StartupChoice.Plain; window.Close(); };
                if (offer.Scene) keep.Click += (s, e) => { choice = StartupChoice.Continue; window.Close(); };
                download.Click += (s, e) => {
                    if (pending != null) return;
                    try {
                        download.Enabled = false;
                        manual.Enabled = false;
                        status.Text = "正在打开更新中心… 关闭此窗口可取消。";
                        pending = OpenCenter(offer.Id == null ? null : offer);
                        elapsed.Restart();
                    } catch { failed(); }
                };
                timer.Tick += (s, e) => {
                    if (pending == null) {
                        if (elapsed.ElapsedMilliseconds >= DecisionMs) window.Close();
                        else countdown();
                        return;
                    }
                    try {
                        if (elapsed.ElapsedMilliseconds >= HandoffMs) { failed(); return; }
                        if (!pending.Ready) return;
                        if (!(offer.Id == null ? pending.Wait() : pending.Confirm())) { failed(); return; }
                        choice = StartupChoice.Transferred;
                        timer.Stop();
                        window.Close();
                    } catch { failed(); }
                };
                stack.Controls.Add(title);
                stack.Controls.Add(description);
                stack.Controls.Add(manual);
                stack.Controls.Add(status);
                stack.Controls.Add(actions);
                actions.Controls.Add(plain);
                if (offer.Scene) actions.Controls.Add(keep);
                actions.Controls.Add(download);
                window.Controls.Add(stack);
                window.AcceptButton = plain;
                window.CancelButton = plain;
                window.Shown += (s, e) => { plain.Focus(); elapsed.Restart(); timer.Start(); };
                countdown();
                try { window.ShowDialog(); }
                finally {
                    timer.Stop();
                    if (pending != null) pending.Dispose();
                }
            }
            return choice;
        }
    }
}
