param([Parameter(Mandatory=$true,Position=0)][ValidateSet('library','location','prepare','reserve','wait','preflight','peek','takeover','change','selftest','seal','retire','cleanup','notice')][string]$Mode)
# Fixed local adapter; no shell execution, network, elevation, registry edits,
# process termination or arguments that select arbitrary volumes or code.
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest

function Guard([bool]$ok) { if (!$ok) { throw 'Unsafe transaction' } }
function Plain([string]$path,[bool]$folder) {
    while ($path) {
        $attrs=[IO.File]::GetAttributes($path)
        Guard (!( $attrs -band [IO.FileAttributes]::ReparsePoint ))
        Guard (([bool]($attrs -band [IO.FileAttributes]::Directory)) -eq $folder)
        $folder=$true
        $path=[IO.Path]::GetDirectoryName($path)
    }
}
# Only for the outer path. Never use this projection for app, ZL-Prelude,
# the transaction workspace or a managed program file.
function Get-OuterRuleRisk($dacl,[string]$at,[bool]$child) {
    # Scan the DACL in order, once per scope. Only a preceding unconditional
    # deny for the SAME SID and right proves that an allow cannot grant it.
    # A different group's membership may vary between accounts.
    $denied=@{}
    foreach ($ace in $dacl) {
        if ($child) {
            if (!$ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::ContainerInherit)) { continue }
        } elseif ($ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::InheritOnly)) { continue }
        if ($ace.AceType.ToString() -notin @('AccessAllowed','AccessDenied')) {
            throw [InvalidOperationException]::new("「$at」包含无法可靠判断的特殊权限项。")
        }
        $who=$ace.SecurityIdentifier.Value
        if ($who -in @($sid.Value,'S-1-5-18','S-1-5-32-544')) { continue }
        # CREATOR OWNER maps to the installing user on a new directory.
        # New-InstallDirectory verifies the actual owner immediately afterwards.
        if ($child -and $who -eq 'S-1-3-0') { continue }
        $mask=$ace.AccessMask -band 0x000d0040
        if ($ace.AccessMask -band 0x10000000) { $mask=0x000d0040 } # GENERIC_ALL
        if (!$mask) { continue }
        if ($ace.AceType -eq [Security.AccessControl.AceType]::AccessDenied) {
            $denied[$who]=[int]$denied[$who] -bor $mask
            continue
        }
        $rights=$mask -band (-bnot [int]$denied[$who])
        if (!$rights) { continue }
        $name=if ($who -eq 'S-1-5-11') { '已认证用户 (S-1-5-11)' } else { $who }
        $reason=if ($rights -band 0x40) { '删除子目录' }
                elseif ($rights -band 0x000c0000) { '修改权限或所有者' }
                else { '删除该目录' }
        if ($child) { return "在「$at」下新建的子目录会继承授予 $name 的「$reason」权限，安装路径可能被移除或替换。" }
        return "「$at」上存在授予 $name 的「$reason」权限，无法排除其他账户移除或替换安装路径的风险。"
    }
}
function Get-ReplacementRisk([string]$existing,[bool]$missing) {
    for ($at=$existing; $at; $at=[IO.Path]::GetDirectoryName($at)) {
        try {
            $acl=Get-Acl -LiteralPath $at -ErrorAction Stop
            $raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
        } catch { throw [InvalidOperationException]::new("无法读取「$at」的权限或所有者。") }
        if (!$raw.Owner -or $null -eq $raw.DiscretionaryAcl -or !$acl.AreAccessRulesCanonical) {
            throw [InvalidOperationException]::new("无法可靠判断「$at」的权限顺序或所有者。")
        }
        # A fixed system volume commonly belongs to Windows Modules Installer.
        # This exception concerns ownership of an ancestor drive root only.
        $systemRootOwner=$at -ne $existing -and $at -eq [IO.Path]::GetPathRoot($env:SystemRoot) -and
            $raw.Owner.Value -eq 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
        if (!$systemRootOwner -and $raw.Owner.Value -notin @($sid.Value,'S-1-5-18','S-1-5-32-544')) {
            return "「$at」的所有者 $($raw.Owner.Value) 可更改目录权限，无法确认安装路径安全。"
        }
        # A parent can grant removal of an existing child even when that
        # permission is not inherited by the child. Check all existing levels.
        $risk=Get-OuterRuleRisk $raw.DiscretionaryAcl $at $false
        if ($risk) { return $risk }
        if ($missing -and $at -eq $existing) {
            $risk=Get-OuterRuleRisk $raw.DiscretionaryAcl $at $true
            if ($risk) { return $risk }
        }
    }
}
function Trusted([string]$path,[bool]$private,[bool]$outer=$false) {
    if ($outer -and !$private) {
        $risk=Get-ReplacementRisk $path $false
        if ($risk) { throw [Security.SecurityException]::new($risk) }
        return
    }
    $acl=Get-Acl -LiteralPath $path
    $acceptable=@($sid.Value,'S-1-5-18','S-1-5-32-544')
    if ($acceptable -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) {
        throw [Security.SecurityException]::new('Untrusted owner')
    }
    if ($private) { Guard ($acl.AreAccessRulesProtected -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $sid.Value) }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or $acceptable -contains $rule.IdentityReference.Value) { continue }
        if ($rule.IdentityReference.Value -eq 'S-1-3-0' -and ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
        # Include DELETE_CHILD. Even a private directory can be replaced from
        # its writable parent by another account with that permission.
        if ($private -or ([int64]$rule.FileSystemRights -band 0x500d0156)) {
            throw [Security.SecurityException]::new('Unsafe directory permissions')
        }
    }
}
function Assert-UpdateLocation([string]$app) {
    Plain $app $true
    $parent=[IO.Path]::GetDirectoryName($app)
    Trusted $app $false
    Trusted $parent $false
    if ($app -match '\\ZL-Prelude\\app\z') {
        # DELETE_CHILD on the selected base can defeat a protected ACL on ZL-Prelude.
        Trusted ([IO.Path]::GetDirectoryName($parent)) $false $true
        if (!(MaybeFree ([IO.Path]::Combine($parent,'manual-update-only')))) {
            throw [InvalidOperationException]::new('Manual updates only')
        }
    }
}
function Sha([byte[]]$bytes) {
    $hash=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
function Hex64($s) { return ($s -is [string] -and $s -cmatch '\A[0-9a-f]{64}\z') }
function Uuid($s) { return ($s -is [string] -and $s -cmatch '\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z') }
function FileId($s) { return ($s -is [string] -and $s -cmatch '\A[0-9]{1,20}:[0-9]{1,20}\z') }
function Managed([string]$path) {
    Guard ($path -cmatch '\A[A-Za-z0-9_\u4e00-\u9fff.-]+(?:/[A-Za-z0-9_.-]+){0,2}\z' -and $path.Length -le 120)
    Guard ($path -notmatch '(?:^|/)[.]|[.](?:/|$)|^(?:Windows|assets|runtime|node_modules)/|^index[.]html$')
    $target=[IO.Path]::GetFullPath([IO.Path]::Combine($root,$path))
    Guard ($target.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -and $target.Length -lt 260)
    $parent=[IO.Path]::GetDirectoryName($target)
    Plain $parent $true
    while ($parent -ne $root) {
        Trusted $parent $false
        $parent=[IO.Path]::GetDirectoryName($parent)
    }
    return $target
}
function Running {
    # Discover by image/command line, and the true parent supplied in handoff.
    # Safety against late orphan mutations is *not* based on process discovery.
    $session=[Diagnostics.Process]::GetCurrentProcess().SessionId
    $filter="SessionId=$session AND (Name='ChatGPT.exe' OR Name='node.exe' OR Name='startup-host.exe' OR Name='capture.exe' OR Name='powershell.exe' OR Name='pwsh.exe' OR Name='cmd.exe')"
    $list=Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,Name,ExecutablePath,CommandLine -OperationTimeoutSec 8
    foreach ($p in $list) {
        if ($p.ProcessId -eq $PID -or $p.ProcessId -eq $req.worker) { continue }
        if ($p.Name -ieq 'ChatGPT.exe') { return $true }
        if ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) { return $true }
        if ($p.CommandLine -and $p.CommandLine.Replace('/','\').IndexOf($root+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
    if ($Mode -eq 'wait') {
        foreach ($id in $req.waitPids) {
            Guard ([long]$id -gt 0 -and [long]$id -le 2147483647)
            try { $proc=[Diagnostics.Process]::GetProcessById([int]$id) }
            catch [ArgumentException] { continue }
            try { if (!$proc.HasExited) { return $true } } finally { $proc.Dispose() }
        }
    }
    return $false
}

# Bounded stat/hash/alternate stream verification on the actual open NTFS
# file, then rename/delete by that same handle and never replace a path. A
# verified source cannot be swapped by name between verification and rename.
function LoadNative {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class PreludeNtFile {
    static readonly IntPtr Invalid = new IntPtr(-1);
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct StreamInfo {
        public long Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=296)]
        public string Name;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
    [DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int cls, IntPtr ptr, uint size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern IntPtr FindFirstStreamW(string path, int level, out StreamInfo stream, int flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool FindNextStreamW(IntPtr find, out StreamInfo stream);
    [DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true)]
    static extern bool FindClose(IntPtr handle);

    static Win32Exception Error() { return new Win32Exception(Marshal.GetLastWin32Error()); }
    static Info Stat(SafeFileHandle h) {
        Info t;
        if (!GetFileInformationByHandle(h,out t)) throw Error();
        if ((t.Attributes & 0x457u) != 0 || t.Links != 1 || t.SizeHigh != 0 ||
                t.SizeLow == 0 || t.SizeLow > 16777216)
            throw new IOException("Not a plain mutable runtime file.");
        return t;
    }
    static string Id(Info t) {
        ulong id = ((ulong)t.IndexHigh << 32) | t.IndexLow;
        return t.Volume.ToString(CultureInfo.InvariantCulture) + ":" + id.ToString(CultureInfo.InvariantCulture);
    }
    static void CheckStreams(string path) {
        StreamInfo s;
        IntPtr find = FindFirstStreamW(path,0,out s,0);
        if (find == Invalid) throw Error();
        try {
            do {
                if (!String.Equals(s.Name,"::$DATA",StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(s.Name,":Zone.Identifier:$DATA",StringComparison.OrdinalIgnoreCase))
                    throw new IOException("Unexpected named stream.");
            } while (FindNextStreamW(find,out s));
            int code = Marshal.GetLastWin32Error();
            if (code != 38) throw new Win32Exception(code); // ERROR_HANDLE_EOF
        } finally { FindClose(find); }
    }
    public static SafeFileHandle PinDirectory(string path) {
        SafeFileHandle handle = CreateFileW(path,0x80u,3,IntPtr.Zero,3,0x02200000u,IntPtr.Zero);
        if (handle.IsInvalid) { Win32Exception e = Error(); handle.Dispose(); throw e; }
        try {
            Info t;
            if (!GetFileInformationByHandle(handle,out t)) throw Error();
            if ((t.Attributes & 0x410u) != 0x10u) throw new IOException("Not a plain directory.");
            return handle;
        } catch { handle.Dispose(); throw; }
    }
    public static string DirectoryId(SafeFileHandle handle) {
        Info t;
        if (!GetFileInformationByHandle(handle,out t)) throw Error();
        return Id(t);
    }
    // Installer snapshot: read only a bounded, single-link regular file through one handle.
    public static byte[] ReadPackage(string path) {
        using (var h = CreateFileW(path,0x80000000u,1,IntPtr.Zero,3,0x00200000u,IntPtr.Zero)) {
            if (h.IsInvalid) throw Error();
            Info t = Stat(h);
            CheckStreams(path);
            using (var stream = new FileStream(h, FileAccess.Read))
            using (var reader = new BinaryReader(stream)) {
                byte[] data = reader.ReadBytes((int)t.SizeLow);
                if (data.Length != t.SizeLow || Stat(h).SizeLow != t.SizeLow) throw new IOException();
                return data;
            }
        }
    }
    public static FileStream Verified(string path, string id, string hash, bool moving) {
        // GENERIC_READ [+ DELETE], FILE_SHARE_READ only; disallow outstanding
        // writers/deleters while checking, and refuse final reparse traversal.
        SafeFileHandle h = CreateFileW(path,moving ? 0x80010000u : 0x80000000u,1,IntPtr.Zero,3,0x00200000u,IntPtr.Zero);
        if (h.IsInvalid) { Win32Exception e = Error(); h.Dispose(); throw e; }
        FileStream file = null;
        try {
            Info t = Stat(h);
            if (Id(t) != id) throw new IOException("Different file identity.");
            CheckStreams(path);
            file = new FileStream(h,FileAccess.Read,4096,false);
            using (SHA256 digest = SHA256.Create())
                if (BitConverter.ToString(digest.ComputeHash(file)).Replace("-","").ToLowerInvariant() != hash)
                    throw new IOException("Different file data.");
            if (Id(Stat(h)) != id) throw new IOException("Different file identity.");
            return file;
        } catch { if (file != null) file.Dispose(); else h.Dispose(); throw; }
    }
    public static void Move(FileStream file, string path) {
        // FileRenameInfo, ReplaceIfExists=FALSE. No copy fallback, and no
        // overwrite at the new name even if a foreign process wins the race.
        byte[] name = Encoding.Unicode.GetBytes(path);
        int sizeOffset = IntPtr.Size * 2, nameOffset = sizeOffset+4;
        // FILE_RENAME_INFO includes the first WCHAR and its alignment padding.
        // Keep FileNameLength as bytes excluding the required trailing UTF-16 zero.
        int size = checked(nameOffset + 4 + name.Length);
        IntPtr p = Marshal.AllocHGlobal(size);
        try {
            for (int n=0;n<size;n++) Marshal.WriteByte(p,n,0);
            Marshal.WriteInt32(p,sizeOffset,name.Length);
            Marshal.Copy(name,0,IntPtr.Add(p,nameOffset),name.Length);
            if (!SetFileInformationByHandle(file.SafeFileHandle,3,p,(uint)size)) throw Error();
        } finally { Marshal.FreeHGlobal(p); }
    }
    public static void Remove(FileStream file) {
        IntPtr p = Marshal.AllocHGlobal(4);
        try {
            Marshal.WriteInt32(p,1);
            if (!SetFileInformationByHandle(file.SafeFileHandle,4,p,4)) throw Error();
        } finally { Marshal.FreeHGlobal(p); }
    }
}
'@
}
$pins=@{}
function PinDirs([string]$at) {
    # The fixed-volume root itself cannot be renamed as a directory. Skip
    # opening a drive-root path (the CreateFile volume syntax is different).
    if (!$at -or $at -ceq [IO.Path]::GetPathRoot($at) -or $pins.ContainsKey($at)) { return }
    $parent=[IO.Path]::GetDirectoryName($at)
    if ($parent) { PinDirs $parent }
    $pins[$at]=[PreludeNtFile]::PinDirectory($at)
}
function PinTransaction([string]$privateDir) {
    PinDirs $root
    Guard ((FileId $req.rootId) -and [PreludeNtFile]::DirectoryId($pins[$root]) -ceq $req.rootId)
    PinDirs $privateDir
}
function VerifyFile([string]$path,$id,$hash,[bool]$moving) {
    Guard ((FileId $id) -and (Hex64 $hash))
    PinDirs ([IO.Path]::GetDirectoryName($path))
    Plain $path $false
    Trusted $path $false
    return [PreludeNtFile]::Verified($path,$id,$hash,$moving)
}
function Small([string]$path,[int]$limit) {
    Plain $path $false
    $meta=[IO.FileInfo]::new($path)
    Guard ($meta.Length -gt 0 -and $meta.Length -le $limit)
    return ,([IO.File]::ReadAllBytes($path))
}

# The slot format is fixed-length ASCII, two preallocated slots. Recovery
# can rotate ownership on a full disk without creating another file, and a
# torn write leaves the previous checksummed slot available.
$slotSize=211
function OpenLease([string]$space) {
    $owner=Small ([IO.Path]::Combine($space,'owner')) 36
    Guard ([Text.Encoding]::ASCII.GetString($owner) -ceq $req.transaction)
    $path=[IO.Path]::Combine($space,'writer-'+$req.transaction+'.lease')
    Plain $path $false
    try {
        $stream=[IO.FileStream]::new($path,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough)
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 65535) -in @(32,33)) { exit 7 }
        throw
    }
    return $stream
}
function ReadLease($stream) {
    Guard ($stream.Length -eq 2*$slotSize)
    $states=@()
    for ($slot=0;$slot -lt 2;$slot++) {
        $buffer=[byte[]]::new($slotSize)
        $stream.Position=$slot*$slotSize
        $step=0
        while ($step -lt $slotSize) {
            $n=$stream.Read($buffer,$step,$slotSize-$step)
            Guard ($n -gt 0)
            $step+=$n
        }
        $s=[Text.Encoding]::ASCII.GetString($buffer)
        if ($s -cmatch '\A([a-f0-9-]{36})([a-f0-9-]{36})([0-9a-f]{64})([AR])([0-9]{10})([a-f0-9]{64})\z') {
            if ((Sha ([Text.Encoding]::ASCII.GetBytes($s.Substring(0,147)))) -cne $Matches[6]) { continue }
            Guard ($Matches[1] -ceq $req.transaction -and $Matches[3] -ceq $req.fingerprint -and (Uuid $Matches[2]))
            $states+=([pscustomobject]@{Slot=$slot;Writer=$Matches[2];Status=$Matches[4];Generation=[long]$Matches[5]})
        }
    }
    Guard ($states.Count -gt 0)
    $state=$states | Sort-Object Generation -Descending | Select-Object -First 1
    if ($states.Count -eq 2) { Guard ([Math]::Abs($states[0].Generation-$states[1].Generation) -eq 1) }
    return $state
}
function Rotate($stream,$state,[string]$next,[string]$status) {
    Guard ((Uuid $next) -and $next -cne $state.Writer -and $state.Generation -lt 9999999999)
    $n=($state.Generation+1).ToString('D10',[Globalization.CultureInfo]::InvariantCulture)
    $prefix=$req.transaction+$next+$req.fingerprint+$status+$n
    $bytes=[Text.Encoding]::ASCII.GetBytes($prefix+(Sha ([Text.Encoding]::ASCII.GetBytes($prefix))))
    Guard ($bytes.Length -eq $slotSize)
    $stream.Position=(1-$state.Slot)*$slotSize
    $stream.Write($bytes,0,$bytes.Length)
    $stream.Flush($true)
    $value=ReadLease $stream
    Guard ($value.Writer -ceq $next -and $value.Status -ceq $status)
}
function DurableNew([string]$path,[byte[]]$bytes) {
    $file=[IO.FileStream]::new($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough)
    try { $file.Write($bytes,0,$bytes.Length); $file.Flush($true) }
    finally { $file.Dispose() }
}
function Reserve {
    Guard ((Uuid $req.transaction) -and (Uuid $req.writer) -and (Hex64 $req.fingerprint) -and $lock.Length -lt 150)
    # Same per-user global mutex as every installer/shortcut mutator.
    $mutex=[Threading.Mutex]::new($false,('Global\ZL-Prelude-Windows-Lifecycle-v1-'+$sid.Value))
    $held=$false
    try {
        try { $held=$mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $held=$true }
        if (!$held -or !(MaybeFree $lock)) { exit 7 }
        LoadNative
        PinTransaction $homePath
        $boot=[IO.Path]::Combine($homePath,'bootstrap-'+$req.transaction)
        Guard (MaybeFree $boot)
        [void][IO.Directory]::CreateDirectory($boot)
        Plain $boot $true
        Trusted $boot $false
        DurableNew ([IO.Path]::Combine($boot,'owner')) ([Text.Encoding]::ASCII.GetBytes($req.transaction))
        $prefix=$req.transaction+$req.writer+$req.fingerprint+'A0000000000'
        $bytes=[byte[]]::new(2*$slotSize)
        $first=[Text.Encoding]::ASCII.GetBytes($prefix+(Sha ([Text.Encoding]::ASCII.GetBytes($prefix))))
        Guard ($first.Length -eq $slotSize)
        [Array]::Copy($first,0,$bytes,0,$slotSize)
        DurableNew ([IO.Path]::Combine($boot,'writer-'+$req.transaction+'.lease')) $bytes
        # No runtime files have been touched. A crash here publishes either
        # no lock or a complete reader-compatible, process-owned marker.
        [IO.Directory]::Move($boot,$lock)
    } finally {
        if ($held) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
function VerifiedJournal {
    Guard (Hex64 $req.plan)
    $bytes=Small ([IO.Path]::Combine($lock,'prepared')) 4096
    Guard ((Sha $bytes) -ceq $req.plan)
    $plan=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($bytes))
    Guard ($plan.schema -eq 2 -and $plan.fingerprint -ceq $req.fingerprint -and
        $plan.transaction -ceq $req.transaction -and (Hex64 $plan.previous) -and (Hex64 $plan.next))
    # prepared is immutable after writer ownership begins; both complete copies
    # are required for forward changes. Recovery tolerates a crash-torn mirror.
    if (!$req.restoring) {
        $journal=Small ([IO.Path]::Combine($lock,'journal')) 4096
        Guard ((Sha $journal) -ceq $req.plan)
    }
    return $plan
}
function MaybeFree([string]$path) {
    # Do not use File.Exists alone for non-file targets or dangling reparse points.
    try { $null=[IO.File]::GetAttributes($path); return $false }
    catch [IO.FileNotFoundException] { return $true }
}
function Apply {
    $plan=VerifiedJournal
    $target=Managed $req.path
    PinDirs ([IO.Path]::GetDirectoryName($target))
    $intentName=(Sha ([Text.Encoding]::UTF8.GetBytes($req.path)))+'.intent'
    $intentRaw=Small ([IO.Path]::Combine($lock,$intentName)) 2048
    Guard ((Sha $intentRaw) -ceq $req.intent)
    $intent=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($intentRaw))
    Guard ($intent.schema -eq 2 -and $intent.transaction -ceq $req.transaction -and $intent.plan -ceq $req.plan -and
        $intent.path -ceq $req.path -and (Uuid $intent.token) -and
        (!$intent.old -or ((Hex64 $intent.old) -and (FileId $intent.previous))) -and
        (!$intent.next -or ((Hex64 $intent.next) -and (FileId $intent.staged))))
    # Do not accept even a well-formed intent for a path outside the actual
    # two bound manifests. Neither the adapter's path check nor local ADS
    # inspection substitutes for the signed runtime membership check.
    $backup=[IO.Path]::Combine($lock,'original',(Sha ([Text.Encoding]::UTF8.GetBytes('managed-files.json'))))
    $before=Small $backup 163840
    $after=Small ([IO.Path]::Combine($lock,'next.json')) 163840
    Guard ((Sha $before) -ceq $plan.previous -and (Sha $after) -ceq $plan.next)
    $oldHash=$null; $newHash=$null
    if ($req.path -ceq 'managed-files.json') {
        $oldHash=$plan.previous; $newHash=$plan.next
    } else {
        $prev=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($before))
        $next=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($after))
        $oldRows=@($prev.files | Where-Object { $_.path -ceq $req.path })
        $newRows=@($next.files | Where-Object { $_.path -ceq $req.path })
        Guard ($oldRows.Count -le 1 -and $newRows.Count -le 1)
        if ($oldRows.Count) { $oldHash=$oldRows[0].sha256 }
        if ($newRows.Count) { $newHash=$newRows[0].sha256 }
    }
    Guard ($intent.old -ceq $oldHash -and $intent.next -ceq $newHash -and $oldHash -cne $newHash)
    $stage=[IO.Path]::Combine($lock,$intent.token+'.new')
    $original=[IO.Path]::Combine($lock,$intent.token+'.undo')
    $displaced=$original
    if ($req.restoring) {
        Guard (!$req.present -or $intent.next)
        $source=$original; $incoming=$intent.old; $incomingId=$intent.previous
        $existing=$null; $existingId=$null
        if ($req.present) { $existing=$intent.next; $existingId=$intent.staged }
        $displaced=[IO.Path]::Combine($lock,$intent.token+'.reverted')
    } else {
        Guard ($req.writer -ceq $intent.writer -and ($req.present -eq [bool]$intent.old))
        $source=$stage; $incoming=$intent.next; $incomingId=$intent.staged
        $existing=$intent.old; $existingId=$intent.previous
    }
    if ($existing) { Guard (MaybeFree $displaced) }
    else { Guard (MaybeFree $target) }
    $from=$null; $move=$null
    try {
        if ($incoming) { $from=VerifyFile $source $incomingId $incoming $true }
        if ($existing) { $move=VerifyFile $target $existingId $existing $true }
        try { Assert-UpdateLocation $root }
        catch [Security.SecurityException] { exit 9 }
        catch { exit 10 }
        if ($move) { [PreludeNtFile]::Move($move,$displaced) }
        if ($from) { [PreludeNtFile]::Move($from,$target) }
    } finally {
        if ($move) { $move.Dispose() }
        if ($from) { $from.Dispose() }
    }
    # A late external swap is not ours: leave lock and both displaced files.
    if ($incoming) {
        $verified=VerifyFile $target $incomingId $incoming $false
        $verified.Dispose()
    } else { Guard (MaybeFree $target) }
    if ($existing) {
        $verified=VerifyFile $displaced $existingId $existing $false
        $verified.Dispose()
    }
}
function Cleanup([string]$archive) {
    foreach ($item in $req.items) {
        # Explicit known files only; never recurse or follow links. Never
        # delete the root, installed files, lease or unknown/private streams.
        if ($item.path -cnotmatch '\A(?:runner/extension/update/[a-z-]+\.(?:mjs|ps1)|original/[0-9a-f]{64}|[0-9a-f]{64}\.intent|[a-f0-9-]{36}\.(?:new|undo|reverted)|(?:prepared|journal|next\.json|committing|committed|worker\.json))\z') { continue }
        try {
            $file=VerifyFile ([IO.Path]::Combine($archive,$item.path)) $item.id $item.hash $true
            try { [PreludeNtFile]::Remove($file) } finally { $file.Dispose() }
        } catch { } # Any uncertainty preserves the file.
    }
}
if ($Mode -eq 'library') { return }
$lease=$null
try {
    $raw=[Console]::ReadLine()
    Guard ($raw.Length -le 131072)
    $req=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw)))
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    $sid=$identity.User
    $principal=[Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 8 }
    $root=$req.root
    Guard ($root -match '\A[a-z]:\\[^:*?<>|\x00-\x1f"]+\z' -and $root -ceq [IO.Path]::GetFullPath($root) -and !$root.EndsWith('\'))
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
    if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { exit 8 }
    try { Assert-UpdateLocation $root }
    catch [Security.SecurityException] { exit 9 }
    catch [InvalidOperationException] {
        if ($_.Exception.Message -ceq 'Manual updates only') { exit 11 }
        exit 10
    }
    catch { exit 10 }
    $key=(Sha ([Text.Encoding]::UTF8.GetBytes($root.ToUpperInvariant()))).Substring(0,24)
    $homePath=[IO.Path]::Combine([IO.Path]::GetDirectoryName($root),'.zl-prelude-update-'+$key)
    Guard ($homePath -ceq $req.home)
    $lock=[IO.Path]::Combine($homePath,'lock')
    if ($Mode -eq 'location') {
        if ($lock.Length -ge 150) { exit 8 }
        [Console]::WriteLine('ZL-TX-OK')
        exit 0
    }
    if (($Mode -in @('prepare','reserve')) -and ![IO.Directory]::Exists($homePath)) {
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        $acl.SetOwner($sid)
        $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
        [void][IO.Directory]::CreateDirectory($homePath,$acl)
    }
    Plain $homePath $true
    Trusted $homePath $true
    if ($Mode -notin @('prepare','reserve','notice','cleanup')) {
        Plain $lock $true
        Trusted $lock $false
    }
    if ($Mode -in @('peek','takeover','change','selftest','seal','retire','cleanup')) {
        Guard ((Uuid $req.transaction) -and (Hex64 $req.fingerprint))
        $space=$lock
        if ($Mode -eq 'cleanup') {
            Guard ($req.archive -cmatch '\Afinished-[a-f0-9-]{36}\z')
            $space=[IO.Path]::Combine($homePath,$req.archive)
            Plain $space $true
            Trusted $space $false
        }
        $lease=OpenLease $space
        $state=ReadLease $lease
        if ($Mode -notin @('peek','cleanup')) {
            Guard (Uuid $req.writer)
            if ($state.Writer -cne $req.writer) { exit 7 }
        }
        if ($Mode -notin @('peek','takeover','cleanup') -and $state.Status -cne 'A') { exit 7 }
    }
    switch ($Mode) {
        'prepare' { Guard ($lock.Length -lt 150) }
        'reserve' { Reserve }
        'peek' { [Console]::WriteLine('ZL-TX-WRITER '+$state.Writer); exit 0 }
        'takeover' { Rotate $lease $state $req.nextWriter 'A' }
        'retire' { Rotate $lease $state $req.nextWriter 'R' }
        'wait' {
            $timer=[Diagnostics.Stopwatch]::StartNew()
            while (Running) {
                if ($timer.Elapsed.TotalSeconds -ge 360) {
                    Add-Type -AssemblyName System.Windows.Forms
                    $answer=[Windows.Forms.MessageBox]::Show('请退出 ChatGPT（包括托盘）、预览和设置窗口，再重试。不会强行关闭任何程序。','ZL-Prelude 更新','RetryCancel','Information')
                    if ($answer -ne 'Retry') { exit 7 }
                    $timer.Restart()
                }
                Start-Sleep -Milliseconds 1200
            }
        }
        'preflight' {
            if (!$req.restoring -and (Running)) { exit 7 }
            LoadNative
            PinTransaction $lock
            foreach ($row in $req.paths) {
                $target=Managed $row.path
                if ($row.hash) {
                    $file=VerifyFile $target $row.id $row.hash $true
                    $file.Dispose()
                } else { Guard (MaybeFree $target) }
            }
        }
        'seal' {
            Guard (Hex64 $req.plan)
            $prepared=Small ([IO.Path]::Combine($lock,'prepared')) 4096
            Guard ((Sha $prepared) -ceq $req.plan)
            $p=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($prepared))
            Guard ($p.schema -eq 2 -and $p.transaction -ceq $req.transaction -and $p.fingerprint -ceq $req.fingerprint)
            $journal=[IO.Path]::Combine($lock,'journal')
            $stream=[IO.FileStream]::new($journal,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough)
            try { $stream.Write($prepared,0,$prepared.Length); $stream.Flush($true) } finally { $stream.Dispose() }
            Guard ((Sha (Small $journal 4096)) -ceq $req.plan)
        }
        'change' {
            if (!$req.restoring -and (Running)) { exit 7 }
            LoadNative
            PinTransaction $lock
            Apply
        }
        'selftest' {
            if (Running) { exit 7 }
            $plan=VerifiedJournal
            $meta=Small ([IO.Path]::Combine($lock,'next.json')) 163840
            Guard ((Sha $meta) -ceq $plan.next)
            $rows=@((ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($meta))).files |
                Where-Object { $_.path -ceq 'extension/startup-host.exe' })
            Guard ($rows.Count -eq 1 -and $rows[0].sha256 -ceq $req.hash)
            LoadNative
            PinTransaction $lock
            $image=Managed 'extension/startup-host.exe'
            $handle=VerifyFile $image $req.id $req.hash $false
            try {
                $info=[Diagnostics.ProcessStartInfo]::new($image,'--self-test')
                $info.WorkingDirectory=$root
                $info.UseShellExecute=$false
                $info.CreateNoWindow=$true
                $probe=[Diagnostics.Process]::Start($info)
                try { Guard ($probe.WaitForExit(30000) -and $probe.ExitCode -eq 0) }
                finally { $probe.Dispose() }
            } finally { $handle.Dispose() }
        }
        'cleanup' {
            Guard ($state.Status -ceq 'R')
            LoadNative
            PinTransaction $space
            Cleanup $space
        }
        'notice' {
            Add-Type -AssemblyName System.Windows.Forms
            $msg=switch ($req.result) {
                'committed' { '更新完成，自检已通过。请重新打开 ChatGPT。' }
                'online-review-failed' { '在线验证更新失败，程序未替换，下载包已保留，请稍后重试。' }
                'restored' { '更新失败，已恢复原版本。' }
                'recovery' { '更新中断。请保留安装目录和旁边的更新备份，先使用原版 ChatGPT。' }
                default { '更新未完成，未替换程序。请确认已退出 ChatGPT 和设置窗口。' }
            }
            if ($req.result -notin @('committed','online-review-failed')) { $msg += [Environment]::NewLine+'手动下载：https://github.com/Zl-Ai-Yt/zl-startup-animation/releases' }
            [void][Windows.Forms.MessageBox]::Show($msg,'ZL-Prelude 更新','OK','Information')
        }
    }
    [Console]::WriteLine('ZL-TX-OK')
    exit 0
} catch { exit 1 }
finally {
    foreach ($entry in $pins.Values) { $entry.Dispose() }
    if ($lease) { $lease.Dispose() }
}
