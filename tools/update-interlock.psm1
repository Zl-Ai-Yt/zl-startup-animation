# Shared installed mutation gate. The updater takes the same per-user kernel
# mutex before publishing its persistent lock; installed BATs never clear it.
$ErrorActionPreference = 'Stop'
$script:LifecycleBusy = 'TX_BUSY：安装、卸载或更新正在进行。请稍后重试，不要强行结束进程。'
$script:LifecycleRecovery = 'TX_RECOVERY：检测到未完成的更新。此操作未开始。请保留原文件夹及旁边的更新备份，按 README 的中断恢复说明用核验过的原版本正式包恢复，再重试。可从 Windows 开始菜单打开原版 ChatGPT。'

function Get-LifecycleAttributes([string]$Path) {
    try { return [IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $null }
}

function Resolve-LifecycleRoot([string]$PackageRoot) {
    $full = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\')
    if ($full -notmatch '\A[A-Za-z]:\\[^:*?<>|\x00-\x1f"]+\z' -or
        $full.Substring(3) -match '(?:[ .](?:\\|$)|\\\\)' -or !$full.Equals($PackageRoot.TrimEnd('\'),[StringComparison]::OrdinalIgnoreCase)) {
        throw '请从动画文件夹的本机完整路径运行，不支持盘符根目录或路径别名。'
    }
    for ($part=$full; $part; $part=[IO.Path]::GetDirectoryName($part)) {
        $attrs = Get-LifecycleAttributes $part
        if ($null -eq $attrs -or !$attrs.HasFlag([IO.FileAttributes]::Directory) -or $attrs.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw '请使用本机原目录，不要通过联接、符号链接或移动后的目录运行安装。'
        }
    }
    # Node also rejects noncanonical project paths. Compare the OS-normalized
    # name to prevent a short-name or alternate drive path hiding a stale lock.
    if (-not ('PreludeLifecycle.DirectoryIdentity' -as [type])) {
        $local=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
        if ($local -notmatch '\A[A-Za-z]:\\') { throw '系统临时目录不可用，未开始安装或卸载。' }
        $compileTemp=[IO.Path]::GetFullPath([IO.Path]::Combine($local,'Temp'))
        if ($compileTemp.StartsWith($full+'\',[StringComparison]::OrdinalIgnoreCase) -or
            $compileTemp.Equals($full,[StringComparison]::OrdinalIgnoreCase)) { throw '无法在工具目录外验证本机路径。' }
        for ($part=$compileTemp; $part; $part=[IO.Path]::GetDirectoryName($part)) {
            $attrs=Get-LifecycleAttributes $part
            if ($null -eq $attrs -or !$attrs.HasFlag([IO.FileAttributes]::Directory) -or $attrs.HasFlag([IO.FileAttributes]::ReparsePoint)) {
                throw '系统临时目录不可用，未开始安装或卸载。'
            }
        }
        # Do not let inherited TEMP/TMP point into an interrupted installation.
        $savedTemp=$env:TEMP
        $savedTmp=$env:TMP
        try {
            $env:TEMP=$compileTemp
            $env:TMP=$compileTemp
            Add-Type -Namespace PreludeLifecycle -Name DirectoryIdentity -MemberDefinition @'
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, uint desired, uint share, IntPtr security, uint open, uint flags, IntPtr template);
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
static extern uint GetFinalPathNameByHandleW(Microsoft.Win32.SafeHandles.SafeFileHandle handle, System.Text.StringBuilder path, uint size, uint flags);
[StructLayout(LayoutKind.Sequential)]
struct FileInfo {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Modified;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
}
[DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true)]
static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, out FileInfo info);
[DllImport("kernel32.dll", ExactSpelling=true)]
static extern uint GetFileType(Microsoft.Win32.SafeHandles.SafeFileHandle file);
public static bool SingleLink(string path) {
    // FILE_READ_ATTRIBUTES, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT.
    using (var h = CreateFileW(path, 0x80, 3, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
        FileInfo info;
        return !h.IsInvalid && GetFileType(h) == 1 && GetFileInformationByHandle(h, out info)
            && (info.Attributes & 0x450) == 0 && info.Links == 1;
    }
}
public static string Name(string path) {
    using (var handle = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
        if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception();
        var name = new System.Text.StringBuilder(32768);
        uint count = GetFinalPathNameByHandleW(handle, name, (uint)name.Capacity, 0);
        if (count == 0 || count >= name.Capacity) throw new System.ComponentModel.Win32Exception();
        string actual = name.ToString();
        if (!actual.StartsWith(@"\\?\", StringComparison.Ordinal)) throw new InvalidOperationException();
        return actual.Substring(4);
    }
}
'@
        } finally {
            $env:TEMP=$savedTemp
            $env:TMP=$savedTmp
        }
    }
    $canonical = [PreludeLifecycle.DirectoryIdentity]::Name($full)
    if (!$canonical.Equals($full,[StringComparison]::OrdinalIgnoreCase)) {
        throw '请从动画文件夹的真实本机路径运行，不能使用短路径或映射盘符。'
    }
    return $canonical
}

function Get-LifecycleMutexName([string]$Sid) {
    if (!$Sid -or $Sid -cnotmatch '\AS-1-[0-9]+(?:-[0-9]+)+\z') { throw '无法确认当前 Windows 用户。' }
    return 'Global\ZL-Prelude-Windows-Lifecycle-v1-' + $Sid
}

function Get-LifecycleHome([string]$Root) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try {
        $sum=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToUpperInvariant())))
        return [IO.Path]::Combine([IO.Path]::GetDirectoryName($Root),'.zl-prelude-update-'+$sum.Replace('-','').Substring(0,24).ToLowerInvariant())
    } finally { $sha.Dispose() }
}

function Test-LifecycleWorker([string]$Lock,[string]$Transaction) {
    $record=[IO.Path]::Combine($Lock,'worker.json')
    $process=$null
    $file=$null
    try {
        $attrs=Get-LifecycleAttributes $record
        if ($null -eq $attrs -or $attrs.HasFlag([IO.FileAttributes]::ReparsePoint) -or $attrs.HasFlag([IO.FileAttributes]::Directory)) { return $false }
        $file=[IO.File]::Open($record,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        if ($file.Length -lt 2 -or $file.Length -gt 1024) { return $false }
        $bytes=[byte[]]::new([int]$file.Length)
        if ($file.Read($bytes,0,$bytes.Length) -ne $bytes.Length) { return $false }
        $w=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($bytes))
        if (!$w -or $w.schema -ne 1 -or $w.transaction -cne $Transaction -or
            ($w.pid -isnot [int] -and $w.pid -isnot [long]) -or $w.pid -lt 1 -or $w.pid -gt [int]::MaxValue -or
            ($w.started -isnot [int] -and $w.started -isnot [long])) { return $false }
        # Read-only classification. Creation time rejects a recycled PID. Even
        # a forged worker record can only choose a message, not permit mutation.
        $process=[Diagnostics.Process]::GetProcessById([int]$w.pid)
        if ($process.ProcessName -ine 'node') { return $false }
        $born=[DateTimeOffset]::new($process.StartTime).ToUnixTimeMilliseconds()
        return !$process.HasExited -and ($w.started - $born) -ge -1500 -and ($w.started - $born) -le 15000
    } catch { return $false }
    finally {
        if ($file) { $file.Dispose() }
        if ($process) { $process.Dispose() }
    }
}

function Get-LifecycleWriterState([string]$Lock) {
    # The persistent marker blocks mutations even during bootstrap/worker
    # hand-off, when Windows would allow opening the writer lease. Reading it
    # here is only to choose the error message; neither outcome authorizes work.
    $stream=$null
    try {
        $owner=[IO.Path]::Combine($Lock,'owner')
        $attrs=Get-LifecycleAttributes $owner
        if ($null -eq $attrs -or $attrs.HasFlag([IO.FileAttributes]::ReparsePoint) -or $attrs.HasFlag([IO.FileAttributes]::Directory)) { return 'TX_RECOVERY' }
        $stream=[IO.File]::Open($owner,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        if ($stream.Length -ne 36) { return 'TX_RECOVERY' }
        $bytes=[byte[]]::new(36)
        if ($stream.Read($bytes,0,$bytes.Length) -ne $bytes.Length) { return 'TX_RECOVERY' }
        $uuid=[Text.Encoding]::ASCII.GetString($bytes)
        if ($uuid -cnotmatch '\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z') { return 'TX_RECOVERY' }
    } catch { return 'TX_RECOVERY' }
    finally { if ($stream) { $stream.Dispose() } }
    $writer=[IO.Path]::Combine($Lock,'writer-'+$uuid+'.lease')
    try {
        $attrs=Get-LifecycleAttributes $writer
        if ($null -eq $attrs -or $attrs.HasFlag([IO.FileAttributes]::ReparsePoint) -or $attrs.HasFlag([IO.FileAttributes]::Directory)) { return 'TX_RECOVERY' }
        $probe=[IO.File]::Open($writer,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)
        $probe.Dispose()
        if (Test-LifecycleWorker $Lock $uuid) { return 'TX_BUSY' }
        return 'TX_RECOVERY'
    } catch {
        $errorObject=$_.Exception
        while ($errorObject.InnerException) { $errorObject=$errorObject.InnerException }
        if ($errorObject -is [IO.IOException] -and (($errorObject.HResult -band 65535) -in @(32,33))) { return 'TX_BUSY' }
        return 'TX_RECOVERY'
    }
}

function Assert-LifecycleIdle([string]$Root) {
    try {
        $home=Get-LifecycleHome $Root
        $attrs=Get-LifecycleAttributes $home
        if ($null -eq $attrs) { return }
        if ($attrs.HasFlag([IO.FileAttributes]::ReparsePoint) -or !$attrs.HasFlag([IO.FileAttributes]::Directory)) { throw $script:LifecycleRecovery }
        $lock=[IO.Path]::Combine($home,'lock')
        $attrs=Get-LifecycleAttributes $lock
        if ($null -eq $attrs) { return }
        $state='TX_RECOVERY'
        if ($attrs.HasFlag([IO.FileAttributes]::Directory) -and !$attrs.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            $state=Get-LifecycleWriterState $lock
        }
    } catch { throw $script:LifecycleRecovery }
    if ($state -eq 'TX_BUSY') { throw $script:LifecycleBusy }
    throw $script:LifecycleRecovery
}

function Enter-AnimationLifecycle([string]$PackageRoot) {
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    try { $name=Get-LifecycleMutexName $identity.User.Value }
    finally { $identity.Dispose() }
    $mutex=$null
    $held=$false
    $transfer=$false
    try {
        $mutex=[Threading.Mutex]::new($false,$name)
        try { $held=$mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $held=$true }
        if (!$held) { throw $script:LifecycleBusy }
        $root=Resolve-LifecycleRoot $PackageRoot
        Assert-LifecycleIdle $root
        $transfer=$true
        return [pscustomobject]@{Mutex=$mutex;Root=$root}
    } finally {
        if (!$transfer -and $mutex) {
            try { if ($held) { $mutex.ReleaseMutex() } }
            finally { $mutex.Dispose() }
        }
    }
}

function Exit-AnimationLifecycle($Lease) {
    if (!$Lease) { return }
    try { $Lease.Mutex.ReleaseMutex() }
    finally { $Lease.Mutex.Dispose() }
}

Export-ModuleMember -Function Enter-AnimationLifecycle,Exit-AnimationLifecycle
