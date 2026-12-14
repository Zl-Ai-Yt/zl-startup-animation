// 驱动窗口交接、宿主启动和通信。
// Part of the native launcher (startup-host.exe); build with extension\host\build.cmd.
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
        // ---- Worker thread ---------------------------------------------------------------

        void Run() {
            if (options.CoverTest) return;
            try {
                SafePath(options.Root, true);
                if (options.SelfTest) { SelfTest(); return; }
                string runtime = SafePath(Path.Combine(options.Root, "Windows", "runtime-temp"), false);
                Directory.CreateDirectory(runtime);
                runtimeDirectory = runtime;
                profile = AppProfile.Load(options.Root);
                BrandMark.Load(options.Root);
                Environment.SetEnvironmentVariable("TEMP", runtime);
                Environment.SetEnvironmentVariable("TMP", runtime);
                Environment.SetEnvironmentVariable("PSModuleAnalysisCachePath", "NUL");
                if (options.Editor != null) { RunEditor(runtime); return; }
                if (!options.Check) AcquireStartupLock();
                string installedAppId = null;
                if (options.InstalledEntry) {
                    ReadInstallation(out installedAppId);
                    Mark("installationVerifiedMs");
                }
                target = Discover(runtime);
                Mark("targetVerifiedMs");
                if (installedAppId != null && !string.Equals(installedAppId, target.AppId, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("The installed animation target no longer matches the registered ChatGPT. Run the animation installer again.");
                if (options.Check) { target.NodeVersion = ProbeNode(target.Node); Mark("nodeCapabilityVerifiedMs"); }
                lock (gate) timings["target"] = target.Record();
                if (options.Check) return;
                if (target.Running.Length > 0) { ui.Send(_ => { RequestRelease("already-running"); ReleaseCoverNow(); }, null); Activate(0); Mark("existingActivatedMs"); return; }
                RunNode(runtime);
            } catch (Exception error) {
                // After a hand-off the runner is ended on purpose; its broken pipe is no error.
                if (!handedOff) { failure = error.Message; resultCode = 1; }
            } finally {
                if (target != null && target.IdentityHandle != null) target.IdentityHandle.Dispose();
                RequestRelease(failure != null ? "failed" : "runner-ended");
                ReleaseStartupLock();
                if (!options.CoverTest) workerDone = true;
            }
        }

        // One startup at a time per package. A second click while ChatGPT is still starting
        // (the black cover is up) would start a second ChatGPT.exe that collides with the
        // first. It waits here until that startup is over (cover released), then finds
        // ChatGPT running and only brings it forward. A semaphore, not a mutex: it is
        // released from the UI thread. Waiting is bounded, so a stuck holder cannot block.
        void AcquireStartupLock() {
            string key;
            using (var hash = SHA256.Create())
                key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(options.Root.ToLowerInvariant()))).Replace("-", "").Substring(0, 32);
            startupLock = new Semaphore(1, 1, "Local\\ZL-Prelude-Windows-Startup-" + key);
            if (startupLock.WaitOne(0)) { startupLockHeld = 1; return; }
            Mark("startupLockWaitStartedMs");
            if (startupLock.WaitOne(30000)) startupLockHeld = 1;
            Mark("startupLockWaitEndedMs");
        }

        void ReleaseStartupLock() {
            if (Interlocked.Exchange(ref startupLockHeld, 0) != 1) return;
            try { startupLock.Release(); } catch (SemaphoreFullException) { }
            Mark("startupLockReleasedMs");
        }

        // Ends this session quietly after a hand-off: the other ChatGPT instance already
        // brought its window forward, so there is no error to show and nothing to animate.
        void HandOff() {
            if (handedOff) return;
            handedOff = true;
            Mark("handedOffMs");
            RequestRelease("handed-off");
            Process current = runner;
            try { if (current != null && !current.HasExited) current.Kill(); } catch (InvalidOperationException) { } catch (Win32Exception) { }
        }

        // Settings, preview and the compatibility self-check start their Node tool directly
        // (no PowerShell in between). The settings server and the browser window outlive
        // this launcher; the self-check runs in its own console window.
        void RunEditor(string runtime) {
            if (options.Editor == "compat-check") { RunCompatCheck(runtime); return; }
            string script = SafePath(Path.Combine(options.Root, "extension\\run-windows.mjs"), true);
            string node = EditorNode(runtime);
            Mark("nodeCapabilityVerifiedMs");
            var info = new ProcessStartInfo(node, Quote(script) + " --" + options.Editor) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = options.Root
            };
            info.EnvironmentVariables["NODE_COMPILE_CACHE"] = Path.Combine(runtime, "node-compile-cache");
            using (Process.Start(info)) { }
            Mark("editorStartedMs");
        }

        // The compatibility self-check. This launcher verifies ChatGPT (package, signature)
        // and starts it WITHOUT the animation on a private loopback debugging port, confirms
        // that port belongs to it, then hands only the read-only page inspection to
        // tools\compat-check.mjs in its own console window. When that window closes it ends
        // what is left of the ChatGPT it started (the tray process). It never touches a
        // ChatGPT that was already running.
        void RunCompatCheck(string runtime) {
            string script = SafePath(Path.Combine(options.Root, "tools", "compat-check.mjs"), true);
            string node = EditorNode(runtime);
            if (target == null) target = Discover(runtime);
            Mark("nodeCapabilityVerifiedMs");
            lock (gate) timings["target"] = target.Record();
            var arguments = new StringBuilder(Quote(script));
            arguments.Append(" --version ").Append(Quote(target.Version));
            arguments.Append(" --package ").Append(Quote(target.Package));
            arguments.Append(" --executable ").Append(Quote(target.Executable));
            int port = 0;
            if (target.Running.Length > 0) arguments.Append(" --running");
            else {
                string problem = null;
                try {
                    port = FreePort();
                    Activate(port);
                    Mark("appActivatedMs");
                    problem = "20 秒内没有出现只属于这次启动的调试端口。";
                    long deadline = Now() + 20000;
                    while (Now() < deadline && launchedProcess != null && !launchedProcess.HasExited) {
                        try { if (Listeners(port, target.Executable).Length > 0) { problem = null; break; } }
                        catch (InvalidOperationException error) { problem = error.Message; }
                        Thread.Sleep(300);
                    }
                } catch (Exception error) { problem = error.Message; }
                if (problem == null) arguments.Append(" --port ").Append(port);
                else arguments.Append(" --launch-error ").Append(Quote(problem.Replace('"', '\'')));
            }
            var info = new ProcessStartInfo(node, arguments.ToString()) { UseShellExecute = false, CreateNoWindow = false, WorkingDirectory = options.Root };
            info.EnvironmentVariables["NODE_COMPILE_CACHE"] = Path.Combine(runtime, "node-compile-cache");
            info.EnvironmentVariables["ANIMATION_PAUSE_AT_EXIT"] = "1";
            using (var check = Process.Start(info)) {
                Mark("editorStartedMs");
                check.WaitForExit();
            }
            if (port != 0) EndOwnLaunch();
        }

        // The self-check refused to start while ChatGPT was running, so every process of the
        // verified executable is from its own launch. Give Browser.close a moment, then end
        // the rest (ChatGPT keeps a tray process after its windows close).
        void EndOwnLaunch() {
            for (int i = 0; i < 20 && Running(target.Executable).Length > 0; i++) Thread.Sleep(200);
            foreach (Process process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(target.Executable))) {
                using (process) {
                    try { if (string.Equals(Native.ImagePath(process.Id), target.Executable, StringComparison.OrdinalIgnoreCase)) process.Kill(); }
                    catch (InvalidOperationException) { } catch (Win32Exception) { }
                }
            }
            Mark("ownLaunchEndedMs");
        }

        static int FreePort() {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            return port;
        }

        // Editors need only a capable Node: the package's runtime\node.exe, then PATH, then
        // the app's bundled Node after the same package and signature checks as a launch.
        string EditorNode(string runtime) {
            var candidates = new List<string> { Path.Combine(options.Root, "runtime", "node.exe") };
            foreach (string directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
                string trimmed = directory.Trim().Trim('"');
                if (trimmed.Length > 0) try { candidates.Add(Path.Combine(trimmed, "node.exe")); } catch (ArgumentException) { }
            }
            foreach (string candidate in candidates) {
                try {
                    if (!File.Exists(candidate)) continue;
                    string node = SafePath(candidate, true);
                    ProbeNode(node);
                    return node;
                } catch (InvalidOperationException) { } catch (IOException) { } catch (UnauthorizedAccessException) { } catch (Win32Exception) { }
            }
            target = Discover(runtime);
            ProbeNode(target.Node);
            return target.Node;
        }

        static string ProbeNode(string node) {
            const string script = "JSON.stringify({compatible:Number(process.versions.node.split('.')[0])>=22&&typeof WebSocket!=='undefined',version:process.version})";
            var info = new ProcessStartInfo(node, "-p " + Quote(script)) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            using (var process = Process.Start(info)) {
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(5000)) { process.Kill(); throw new InvalidOperationException("The bundled Node capability probe timed out."); }
                Dictionary<string, object> result;
                try { result = Json.Parse(output.GetAwaiter().GetResult().Trim()) as Dictionary<string, object>; } catch (FormatException) { result = null; }
                if (process.ExitCode != 0 || result == null || !result.ContainsKey("compatible") || !(result["compatible"] is bool) || !(bool)result["compatible"])
                    throw new InvalidOperationException("Node.js 22+ with WebSocket is required.");
                errors.GetAwaiter().GetResult();
                return GetString(result, "version");
            }
        }

        static object[] Running(string executable, int except = 0) {
            var records = new List<object>();
            foreach (Process process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(executable))) {
                using (process) {
                    if (process.Id == except || !string.Equals(Native.ImagePath(process.Id), executable, StringComparison.OrdinalIgnoreCase)) continue;
                    var record = new Dictionary<string, object>();
                    record.Add("pid", process.Id); record.Add("path", executable);
                    records.Add(record);
                }
            }
            return records.ToArray();
        }

        // The activated ChatGPT found another instance (one started some other way at the same
        // moment, or one still shutting down), passed its arguments on and exited. That
        // instance's window was brought forward instead; there is nothing to animate.
        sealed class HandedOffException : Exception { }

        // The user's "play scene sound" switch (settings page; off unless turned on), read from
        // the media library's settings. Anything unreadable counts as off.
        bool SceneSoundOn() {
            try {
                string path = Path.Combine(options.Root, "Windows", "media-library", "library.json");
                if (!File.Exists(path) || new FileInfo(path).Length > 32 * 1024 * 1024) return false;
                var library = Json.Parse(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                object playback, sound, mode;
                if (library == null || !library.TryGetValue("scenePlayback", out playback)) return false;
                var values = playback as Dictionary<string, object>;
                if (values == null || !values.TryGetValue("sceneSound", out sound) || !(sound is bool) || !(bool)sound) return false;
                return !(values.TryGetValue("mode", out mode) && string.Equals(mode as string, "poster", StringComparison.Ordinal));
            } catch (Exception) { return false; }
        }

        Dictionary<string, object> Activate(int port) {
            if (port != 0 && Running(target.Executable).Length != 0) throw new InvalidOperationException("ChatGPT is already running. Use the existing window.");
            string arguments = port != 0 ? "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port : "";
            // A page may not start sound before the user's first click. With the scene sound
            // switch on, ChatGPT's browser shell is asked to allow it for this launch.
            if (port != 0 && SceneSoundOn()) { arguments += " --autoplay-policy=no-user-gesture-required"; timings["sceneSound"] = true; }
            uint pid = WindowsBootInstalledActivation.Launch(target.AppId, arguments);
            string image = Native.ImagePath((int)pid);
            if (image != null && !string.Equals(image, target.Executable, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The activated process does not match the verified application.");
            if (port != 0 && image == null) {
                if (Running(target.Executable, (int)pid).Length != 0) throw new HandedOffException();
                throw new InvalidOperationException("ChatGPT exited immediately after it was started.");
            }
            Process process = null;
            if (port != 0) {
                try { process = Process.GetProcessById((int)pid); }
                catch (ArgumentException) { if (Running(target.Executable, (int)pid).Length != 0) throw new HandedOffException(); throw; }
            }
            try {
                if (port != 0) {
                    IntPtr handle = process.Handle;
                    launchedProcess = process;
                    launchedAt = Now();
                    launchPid = (int)pid;
                    Mark("appActivatedMs");
                    lock (gate) timings["launchPid"] = (int)pid;
                    ui.Post(_ => InstallHooks((int)pid), null);
                }
            } finally { if (process != null && launchedProcess != process) process.Dispose(); }
            if (target.IdentityHandle != null) { target.IdentityHandle.Dispose(); target.IdentityHandle = null; }
            var result = new Dictionary<string, object>();
            result.Add("launched", true); result.Add("mode", "installed"); result.Add("pid", (int)pid);
            result.Add("executable", target.Executable); result.Add("appId", target.AppId); result.Add("port", port);
            return result;
        }

        static object[] Listeners(int port, string executable) {
            var records = new List<object>();
            foreach (int family in new[] { 2, 23 }) {
                uint size = 0;
                uint status = Native.GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 3, 0);
                if (status != 122 && status != 0) throw new InvalidOperationException("Could not inspect the debugging listener.");
                IntPtr table = IntPtr.Zero;
                uint length = 0;
                try {
                    for (int attempt = 0; attempt < 4; attempt++) {
                        if (size < 4 || size > 16777216) throw new InvalidOperationException("Invalid listener table size.");
                        length = size; table = Marshal.AllocHGlobal((int)length);
                        status = Native.GetExtendedTcpTable(table, ref size, false, family, 3, 0);
                        if (status == 0) break;
                        Marshal.FreeHGlobal(table); table = IntPtr.Zero;
                        if (status != 122) throw new InvalidOperationException("Could not read the debugging listener table.");
                    }
                    if (table == IntPtr.Zero || status != 0) throw new InvalidOperationException("The listener table changed too quickly. Retry.");
                    int count = Marshal.ReadInt32(table), rowSize = family == 2 ? 24 : 56, portOffset = family == 2 ? 8 : 20;
                    if (count < 0 || 4L + (long)count * rowSize > length) throw new InvalidOperationException("Invalid listener table.");
                    for (int index = 0; index < count; index++) {
                        int row = 4 + index * rowSize;
                        int localPort = (Marshal.ReadByte(table, row + portOffset) << 8) | Marshal.ReadByte(table, row + portOffset + 1);
                        if (localPort != port) continue;
                        if (family == 23) throw new InvalidOperationException("An IPv6 listener also owns the debugging port.");
                        var address = new byte[4];
                        Marshal.Copy(IntPtr.Add(table, row + 4), address, 0, 4);
                        string text = new IPAddress(address).ToString();
                        int pid = Marshal.ReadInt32(table, row + 20);
                        if (text != "127.0.0.1" || !string.Equals(Native.ImagePath(pid), executable, StringComparison.OrdinalIgnoreCase))
                            throw new InvalidOperationException("The listener is not owned exclusively by the selected ChatGPT on loopback.");
                        var record = new Dictionary<string, object>();
                        record.Add("address", text); record.Add("port", port); record.Add("pid", pid); record.Add("path", executable);
                        records.Add(record);
                    }
                } finally { if (table != IntPtr.Zero) Marshal.FreeHGlobal(table); }
            }
            return records.ToArray();
        }

        internal static string Quote(string value) {
            if (value.IndexOf('"') >= 0 || value.IndexOf('\n') >= 0 || value.IndexOf('\r') >= 0 || value.IndexOf('\0') >= 0) throw new ArgumentException("Invalid process argument.");
            int slashes = 0;
            for (int i = value.Length - 1; i >= 0 && value[i] == '\\'; i--) slashes++;
            return "\"" + value + new string('\\', slashes) + "\"";
        }

        Dictionary<string, object> TargetState() {
            var state = new Dictionary<string, object>();
            long shown = targetShownAt;
            double revealedAt;
            lock (gate) revealedAt = revealedEpochMs;
            state.Add("shown", shown > 0);
            state.Add("revealed", shown > 0 && (coverRevealed || !options.Cover));
            state.Add("visibleMs", shown > 0 ? (int)Math.Max(0, Now() - shown) : 0);
            if (revealedAt > 0) state.Add("revealedAt", revealedAt);
            return state;
        }

        // UI thread: the window is on screen and no longer covered. Records the moment and
        // pushes it to the runner, so the page does not have to poll for it.
        void MarkRevealed() {
            lock (gate) {
                if (revealedEpochMs > 0) return;
                revealedEpochMs = Native.EpochMs();
            }
            Trace("revealed");
            ThreadPool.QueueUserWorkItem(_ => PushEvent("revealed", TargetState()));
        }

        void PushEvent(string name, object result) {
            var message = new Dictionary<string, object>();
            message.Add("event", name); message.Add("nonce", runnerNonce); message.Add("result", result);
            WriteRunner(message);
        }

        void WriteRunner(Dictionary<string, object> message) {
            lock (runnerWriteGate) {
                if (runnerWriter == null) return;
                try { runnerWriter.WriteLine(Json.Write(message)); }
                catch (IOException) { } catch (ObjectDisposedException) { }
            }
        }

        void RunNode(string runtime) {
            int port = FreePort();
            string session = SafePath(Path.Combine(options.Root, "extension", "installed-session.mjs"), true);
            var info = new ProcessStartInfo(target.Node, Quote(session) + " --installed --activate-running") {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = options.Root,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false)
            };
            // V8 code cache for the runner's module graph (Node 22.1+); safe to delete at any time.
            info.EnvironmentVariables["NODE_COMPILE_CACHE"] = Path.Combine(runtime, "node-compile-cache");
            string nonce = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");
            using (var process = new Process { StartInfo = info }) {
                bool started = false;
                Dictionary<string, object> launched = null;
                string launchError = null;
                try {
                    started = process.Start();
                    if (!started) throw new InvalidOperationException("Could not start the animation runner.");
                    runner = process;
                    Mark("nodeStartedMs");
                    var errors = process.StandardError.ReadToEndAsync();
                    using (var writer = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false), 4096, true) { AutoFlush = true }) {
                        var hello = new Dictionary<string, object>();
                        hello.Add("protocol", 1); hello.Add("nonce", nonce); hello.Add("port", port);
                        hello.Add("nativeCover", options.Cover); hello.Add("windowState", true);
                        // The host also pushes {"event":"revealed"} when the window is revealed.
                        hello.Add("revealEvents", true);
                        lock (runnerWriteGate) {
                            writer.WriteLine(Json.Write(hello));
                            runnerNonce = nonce; runnerWriter = writer;
                        }
                        // ChatGPT takes seconds to create its window; start it now instead of after the
                        // runner has loaded. The runner's launch request receives this same result.
                        ui.Send(_ => PrepareLaunchCover(), null);
                        try { launched = Activate(port); }
                        catch (HandedOffException) { HandOff(); }
                        catch (Exception error) { launchError = error.Message; RequestRelease("launch-failed"); }
                        if (launched != null) WatchDebugPort(port, process.Id);
                        string line;
                        while ((line = ReadBoundedLine(process.StandardOutput, 65536)) != null) {
                            Dictionary<string, object> request;
                            try { request = Json.Parse(line) as Dictionary<string, object>; } catch (FormatException) { request = null; }
                            int id;
                            if (request == null || !request.ContainsKey("id") || !(request["id"] is int) || (id = (int)request["id"]) <= 0 ||
                                !request.ContainsKey("nonce") || !string.Equals(request["nonce"] as string, nonce, StringComparison.Ordinal))
                                throw new InvalidOperationException("Invalid private animation request.");
                            object result = null; string error = null;
                            try {
                                string action = GetString(request, "action");
                                bool empty = GetString(request, "appPath") == "" && GetString(request, "appId") == "" && GetInt(request, "port") == 0;
                                if (action == "discover") {
                                    if (!empty) throw new InvalidOperationException("Invalid discovery request.");
                                    result = target.Record(); Mark("nodeHandshakeMs");
                                } else if (action == "cover-release") {
                                    if (!empty) throw new InvalidOperationException("Invalid cover release.");
                                    Interlocked.Exchange(ref releaseRequestedAt, Now()); Interlocked.Exchange(ref holdUntil, 0);
                                    releaseRequested = true; Mark("rendererBlackReadyMs");
                                    ui.Post(_ => { if (targetShownAt > 0) StartDarkConfirmation(); }, null);
                                    var released = new Dictionary<string, object>(); released.Add("released", true); result = released;
                                } else if (action == "cover-hold") {
                                    if (!empty) throw new InvalidOperationException("Invalid cover hold.");
                                    bool holding = options.Cover && !releaseCover && !releaseRequested;
                                    if (holding) { Interlocked.Exchange(ref holdUntil, Now() + CoverHoldRenewMs); lock (gate) if (!timings.ContainsKey("coverHoldStartedMs")) timings["coverHoldStartedMs"] = Math.Round(clock.Elapsed.TotalMilliseconds, 3); }
                                    var held = new Dictionary<string, object>(); held.Add("held", holding); result = held;
                                } else if (action == "target-state") {
                                    if (!empty) throw new InvalidOperationException("Invalid window state request.");
                                    result = TargetState();
                                } else {
                                    if (!string.Equals(GetString(request, "appPath"), target.Executable, StringComparison.OrdinalIgnoreCase) ||
                                        !string.Equals(GetString(request, "appId"), target.AppId, StringComparison.OrdinalIgnoreCase))
                                        throw new InvalidOperationException("The runner requested another application.");
                                    int requestedPort = GetInt(request, "port");
                                    if (action == "inspect" && requestedPort == 0) result = target.Record();
                                    else if (requestedPort == port && action == "launch") {
                                        if (launchError != null) throw new InvalidOperationException(launchError);
                                        result = launched;
                                    } else if (requestedPort == port && action == "listener") result = Listeners(port, target.Executable);
                                    else throw new InvalidOperationException("Unsupported private animation request.");
                                }
                            } catch (Exception failed) { error = failed.Message; }
                            var response = new Dictionary<string, object>();
                            response.Add("id", id); response.Add("nonce", nonce);
                            if (error != null) { response.Add("ok", false); response.Add("error", error); }
                            else { response.Add("ok", true); response.Add("result", result); }
                            lock (runnerWriteGate) writer.WriteLine(Json.Write(response));
                        }
                        lock (runnerWriteGate) runnerWriter = null;
                    }
                    process.WaitForExit();
                    resultCode = handedOff ? 0 : process.ExitCode;
                    string message = errors.GetAwaiter().GetResult();
                    if (resultCode != 0) throw new InvalidOperationException(string.IsNullOrWhiteSpace(message) ? "The animation runner failed." : message.Trim());
                } finally {
                    StopDebugWatch();
                    lock (runnerWriteGate) runnerWriter = null;
                    releaseCover = true;
                    if (started && !process.HasExited) {
                        try { process.StandardInput.Close(); if (!process.WaitForExit(2000)) process.Kill(); } catch (InvalidOperationException) { }
                    }
                }
            }
        }

        // ---- Debugging-port watch ---------------------------------------------------------
        // ChatGPT keeps the loopback debugging port open until it exits, and that port has
        // no authentication: a connected program can read and drive the ChatGPT page. While
        // the session runs, every other local process that connects is reported once. The
        // warning waits until the opening is over, so it never interrupts it.
        const int DebugWatchIntervalMs = 2000, DebugWarnAfterRevealMs = 10000;
        System.Threading.Timer debugWatch;
        readonly HashSet<int> debugClientsSeen = new HashSet<int>();
        readonly List<string> debugWarnings = new List<string>();
        readonly List<object> debugClients = new List<object>();

        void WatchDebugPort(int port, int runnerPid) {
            debugWatch = new System.Threading.Timer(_ => {
                try { CheckDebugClients(port, runnerPid); }
                catch (Exception error) { lock (gate) timings["debugWatchError"] = error.Message; }
            }, null, DebugWatchIntervalMs, DebugWatchIntervalMs);
        }

        void StopDebugWatch() {
            var watch = Interlocked.Exchange(ref debugWatch, null);
            if (watch != null) watch.Dispose();
        }

        void CheckDebugClients(int port, int runnerPid) {
            foreach (int pid in DebugPortClients(port)) {
                if (pid == runnerPid || pid == (int)OwnProcess) continue;
                lock (debugClientsSeen) if (!debugClientsSeen.Add(pid)) continue;
                string path = Native.ImagePath(pid);
                // ChatGPT's own processes may talk to their own port.
                if (path != null && target != null && string.Equals(path, target.Executable, StringComparison.OrdinalIgnoreCase)) continue;
                var record = new Dictionary<string, object>();
                record.Add("pid", pid); record.Add("path", path ?? ""); record.Add("atMs", Now());
                lock (gate) { debugClients.Add(record); timings["foreignDebugClients"] = debugClients.ToArray(); }
                Trace("debug client " + pid);
                lock (debugWarnings) debugWarnings.Add((path ?? "未知程序") + "（进程 " + pid + "）");
            }
            double revealedAt;
            lock (gate) revealedAt = revealedEpochMs;
            if (revealedAt <= 0 || Native.EpochMs() - revealedAt < DebugWarnAfterRevealMs) return;
            string[] pending;
            lock (debugWarnings) { pending = debugWarnings.ToArray(); debugWarnings.Clear(); }
            if (pending.Length == 0) return;
            string text = "有其他程序连接了 ChatGPT 的调试端口：\n\n" + string.Join("\n", pending) +
                "\n\n经启动动画打开的 ChatGPT 在退出前会一直开着本机调试端口，连上它的程序可以读取和操作 ChatGPT 页面（包括登录状态）。" +
                "\n\n如果这不是你自己运行的调试工具，请立即完全退出 ChatGPT（包括托盘图标）。";
            // Its own background thread: the warning never blocks the launcher or its exit.
            new Thread(() => Native.MessageBox(IntPtr.Zero, text, "ChatGPT 启动动画：安全提醒", 0x30 | 0x10000 | 0x40000)) { IsBackground = true }.Start();
        }

        // Owning processes of established IPv4 loopback connections to the debugging port
        // (the client side of each connection: its remote port is the debugging port).
        static List<int> DebugPortClients(int port) {
            var clients = new List<int>();
            uint size = 0;
            uint status = Native.GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 4 /* TCP_TABLE_OWNER_PID_CONNECTIONS */, 0);
            if (status != 122 && status != 0) return clients;
            for (int attempt = 0; attempt < 4; attempt++) {
                if (size < 4 || size > 16777216) return clients;
                uint length = size;
                IntPtr table = Marshal.AllocHGlobal((int)length);
                try {
                    status = Native.GetExtendedTcpTable(table, ref size, false, 2, 4, 0);
                    if (status == 122) continue;
                    if (status != 0) return clients;
                    int count = Marshal.ReadInt32(table);
                    if (count < 0 || 4L + (long)count * 24 > length) return clients;
                    for (int index = 0; index < count; index++) {
                        int row = 4 + index * 24;
                        if (Marshal.ReadInt32(table, row) != 5 /* ESTABLISHED */) continue;
                        int remotePort = (Marshal.ReadByte(table, row + 16) << 8) | Marshal.ReadByte(table, row + 17);
                        if (remotePort != port) continue;
                        // 127.0.0.1 in network order.
                        if (Marshal.ReadByte(table, row + 12) != 127) continue;
                        int pid = Marshal.ReadInt32(table, row + 20);
                        if (pid > 0 && !clients.Contains(pid)) clients.Add(pid);
                    }
                    return clients;
                } finally { Marshal.FreeHGlobal(table); }
            }
            return clients;
        }

        internal static string ReadBoundedLine(TextReader reader, int limit) {
            var line = new StringBuilder();
            int value;
            while ((value = reader.Read()) != -1) {
                if (value == '\n') return line.ToString().TrimEnd('\r');
                if (line.Length >= limit) throw new InvalidOperationException("Oversized animation request.");
                line.Append((char)value);
            }
            return line.Length != 0 ? line.ToString() : null;
        }

        static string GetString(Dictionary<string, object> values, string key) {
            object value;
            if (!values.TryGetValue(key, out value) || !(value is string)) throw new InvalidOperationException("Invalid request field: " + key);
            return (string)value;
        }

        static int GetInt(Dictionary<string, object> values, string key) {
            object value;
            if (!values.TryGetValue(key, out value) || !(value is int)) throw new InvalidOperationException("Invalid request field: " + key);
            return (int)value;
        }
    }
}
