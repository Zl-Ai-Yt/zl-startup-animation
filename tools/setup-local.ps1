$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$env:PSModuleAnalysisCachePath='NUL'
$env:PSModulePath=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
$Lifecycle=$null
$targetLease=$null
$pins=@{}
$created=[Collections.Generic.List[object]]::new()
$ownedDirs=@{}
$installState=@{HandedOff=$false; App=$null}
$prepared=$false
function Save-IncompleteSetup {
    # Local setup may already have produced user data. Only relocate an intact,
    # newly created private copy containing known bootstrap outputs. Never recurse
    # into an unknown directory, or modify an installation opened for repair.
    $app=$installState.App
    $parent=[IO.Path]::GetDirectoryName($app)
    $known=@{}
    foreach ($entry in $created) { $known.Add($entry.Path,$entry) }
    $queue=[Collections.Generic.Stack[string]]::new()
    $queue.Push($parent)
    $seen=0
    while ($queue.Count) {
        $dir=$queue.Pop()
        PinDirs $dir
        Guard ([PreludeNtFile]::DirectoryId($pins[$dir]) -ceq $ownedDirs[$dir])
        $seen++
        foreach ($path in [IO.Directory]::GetFileSystemEntries($dir)) {
            if ($known.ContainsKey($path)) {
                $item=$known[$path]
                if ($item.Directory) { $queue.Push($path); continue }
                $probe=[PreludeNtFile]::Verified($path,$item.Id,$item.Hash,$false)
                $probe.Dispose()
                $seen++
            } else {
                Guard ($path -ieq $report -or $path -ieq "$temp\signature-cache.json" -or $path -ieq "$temp\startup-host.jitprofile")
                $null=Read-InstallFile $path
            }
        }
    }
    Guard ($seen -eq $created.Count-$installState.OuterCount)
    $recovery=[IO.Path]::Combine($installState.Existing,'待删除')
    if (MaybeFree $recovery) { [PreludeSetup.Directory]::Create($recovery,$null) }
    Plain $recovery $true
    PinDirs $recovery
    $save=[IO.Path]::Combine($recovery,'ZL-Prelude-'+[guid]::NewGuid().ToString('N'))
    foreach ($key in @($pins.Keys)) {
        if ($key -eq $parent -or $key.StartsWith($parent+'\',[StringComparison]::OrdinalIgnoreCase)) {
            $pins[$key].Dispose()
            $pins.Remove($key)
        }
    }
    $handle=[PreludeSetup.Directory]::OpenForRollback($parent)
    try {
        Guard ([PreludeNtFile]::DirectoryId($handle) -ceq $ownedDirs[$parent])
        Plain $parent $true
        [PreludeSetup.Directory]::Save($handle,$save)
    } finally { $handle.Dispose() }
    $created.RemoveRange($installState.OuterCount,$created.Count-$installState.OuterCount)
    Write-Host "仅将本次未完成的安装副本保留在「$save」。" -ForegroundColor Yellow
}
# Per-process receipts only. Never infer ownership from a path or an empty folder.
function Register-InstallDirectory([string]$path) {
    $handle=$pins[$path]
    $id=[PreludeNtFile]::DirectoryId($handle)
    $ownedDirs.Add($path,$id)
    $created.Add([pscustomobject]@{Path=$path; Id=$id; Directory=$true})
}
function Ensure-InstallSubdirectory([string]$path) {
    if ($ownedDirs.ContainsKey($path)) { return }
    Ensure-InstallSubdirectory ([IO.Path]::GetDirectoryName($path))
    New-InstallDirectory $path $false
}
function Undo-FirstCopy {
    # Only unwind this run's exclusive creations, children before parents.
    if ($installState.HandedOff) {
        try { Save-IncompleteSetup }
        catch {
            Write-Host "无法安全归集全部内容，已保留「$($installState.App)」。请检查本机资源或从该目录重试。" -ForegroundColor Yellow
            return
        }
    }
    for ($i=$created.Count-1; $i -ge 0; $i--) {
        $entry=$created[$i]
        $path=$entry.Path
        try {
            $parent=[IO.Path]::GetDirectoryName($path)
            PinDirs $parent
            if ($ownedDirs.ContainsKey($parent)) {
                Guard ([PreludeNtFile]::DirectoryId($pins[$parent]) -ceq $ownedDirs[$parent])
            }
            if ($entry.Directory) {
                if ($pins.ContainsKey($path)) { $pins[$path].Dispose(); $pins.Remove($path) }
                $handle=[PreludeSetup.Directory]::OpenForRollback($path)
                try {
                    Guard ([PreludeNtFile]::DirectoryId($handle) -ceq $entry.Id)
                    Plain $path $true
                    [PreludeSetup.Directory]::RemoveEmpty($handle)
                } finally { $handle.Dispose() }
            } else {
                $file=[PreludeNtFile]::Verified($path,$entry.Id,$entry.Hash,$true)
                try { [PreludeNtFile]::Remove($file) } finally { $file.Dispose() }
            }
        } catch {
            Write-Host "保留未确认、非空或占用中的项目：$path" -ForegroundColor Yellow
        }
    }
}
# First install. The existing lifecycle mutex is held across selection, copy and preparation.
# Use the same path, ACL and NTFS handle checks as the updater, without reserving a transaction.
function New-InstallDirectory([string]$Path, [bool]$Protected) {
    if (!(MaybeFree $Path)) { throw "已有同名文件或目录，不会合并、覆盖或修改权限：$Path" }
    if ($Protected) {
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($who in @($sid.Value,'S-1-5-18','S-1-5-32-544')) {
            $principal=[Security.Principal.SecurityIdentifier]::new($who)
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                $principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        }
        [PreludeSetup.Directory]::Create($Path,$acl.GetSecurityDescriptorBinaryForm())
    } else {
        [PreludeSetup.Directory]::Create($Path,$null)
    }
    PinDirs $Path
    Plain $Path $true
    if ((Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) {
        throw "新目录所有者发生变化，已停止：$Path"
    }
    Register-InstallDirectory $Path
    if ($Protected) {
        Trusted $Path $false
        $actual=Get-Acl -LiteralPath $Path
        if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) {
            throw '无法确认新建目录的所有者和独立权限，已停止。'
        }
    }
}
function Read-InstallFile([string]$File) {
    PinDirs ([IO.Path]::GetDirectoryName($File))
    return ,([PreludeNtFile]::ReadPackage($File))
}
function Write-InstallFile([string]$File,[byte[]]$Bytes) {
    $stream=[IO.File]::Open($File,'CreateNew','Write','None')
    try {
        $entry=[pscustomobject]@{Path=[IO.Path]::GetFullPath($File);Id=[PreludeNtFile]::DirectoryId($stream.SafeFileHandle);Directory=$false;Hash=(Sha $Bytes)}
        $created.Add($entry)
        $stream.Write($Bytes,0,$Bytes.Length)
        $stream.Flush($true)
    }
    finally { $stream.Dispose() }
}
function Get-InstallImage([string]$Source) {
    # Snapshot the exact managed payload. No wildcards, local assets or installation state.
    $manifest=Read-InstallFile ([IO.Path]::Combine($Source,'managed-files.json'))
    Guard ($manifest.Length -le 163840)
    $utf8=[Text.UTF8Encoding]::new($false,$true)
    $meta=ConvertFrom-Json -InputObject $utf8.GetString($manifest)
    Guard ($meta.schema -eq 1 -and $meta.files.Count -gt 0 -and $meta.files.Count -lt 512)
    $paths=[string[]]@($meta.files | ForEach-Object { $_.path })
    $pinName='extension/update/transaction-zip.mjs'
    $pinFile=Read-InstallFile ([IO.Path]::Combine($Source,$pinName))
    $pin=[regex]::Matches($utf8.GetString($pinFile),"(?m)^export const MANAGED_PATHS_SHA256 = '([0-9a-f]{64})';\r?$")
    Guard ($pin.Count -eq 1 -and (Sha $utf8.GetBytes([string]::Join([char]10,$paths))) -ceq $pin[0].Groups[1].Value)
    $image=@{'managed-files.json'=$manifest}
    $total=0
    foreach ($row in $meta.files) {
        $name=$row.path
        Guard ($name -is [string] -and $name -cmatch '\A[A-Za-z0-9_\u4e00-\u9fff.-]+(?:/[A-Za-z0-9_.-]+){0,2}\z' -and
            $name -notmatch '(?:^|/)[.]|[.](?:/|$)|^(?:Windows|assets|runtime|node_modules)/|^index[.]html$' -and
            !$image.ContainsKey($name) -and (Hex64 $row.sha256))
        if ($name -ceq $pinName) { $data=$pinFile }
        else { $data=Read-InstallFile ([IO.Path]::Combine($Source,$name)) }
        $total+=$data.Length
        if ($total -gt 64MB -or $data.Length -ne $row.size -or (Sha $data) -cne $row.sha256) {
            throw "文件大小或 SHA-256 不符：$name"
        }
        $image.Add($name,$data)
    }
    return $image
}
function Assert-CanCreate([string]$path) {
    $code=[PreludeSetup.Directory]::CheckCreate($path)
    if ($code -eq 5) { throw "当前账户没有在「$path」中创建子目录的权限。请选择可写位置。" }
    if ($code) { throw "无法确认能否在「$path」中创建子目录（Windows 错误 $code）。" }
}
function Resolve-InstallBase([string]$Value) {
    $path=$Value.Trim().Trim('"').Replace('/','\')
    if ($path -notmatch '\A[A-Za-z]:\\[^:*?<>|\x00-\x1f"]*\z' -or $path.Substring(3) -match '(?:[ .](?:\\|$)|\\\\)' -or
        $path -match '\\(?:con|aux|prn|nul|com[0-9]|lpt[0-9])(?:[.\\]|$)' -or $path -ne [IO.Path]::GetFullPath($path)) {
        throw '请填写本机盘符开头的完整目录，不支持相对路径、网络目录或路径别名。'
    }
    if ($path.Length -gt 3) { $path=$path.TrimEnd('\') }
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw '请选择本机固定 NTFS 磁盘。' }
    $parent=[IO.Path]::Combine($path,'ZL-Prelude')
    $lockPath=[IO.Path]::Combine($parent,'.zl-prelude-update-'+('0'*24)+'\lock')
    if ($lockPath.Length -ge 150) { throw '安装路径太长，请改用较短的本机目录。' }
    if ($parent.StartsWith($sourceRoot+'\',[StringComparison]::OrdinalIgnoreCase)) { throw '请在解压包之外选择独立的位置。' }

    # Walk from the volume outwards. Never probe a child through an unverified ancestor.
    $existing=$drive.Name
    $missing=@()
    foreach ($part in ($path.Substring(3) -split '\\')) {
        if (!$part) { continue }
        if ($part -ieq 'ZL-Prelude') { throw '请输入 ZL-Prelude 的上一级目录，不要选择已有安装或 app 目录。' }
        $next=[IO.Path]::Combine($existing,$part)
        if ($missing.Count) { $missing+=[IO.Path]::Combine($missing[-1],$part); continue }
        if (MaybeFree $next) { $missing+=$next; continue }
        $attr=[IO.File]::GetAttributes($next)
        if ($attr -band [IO.FileAttributes]::ReparsePoint) { throw "「$next」是链接或重解析路径，请使用真实目录。" }
        if (!($attr -band [IO.FileAttributes]::Directory)) { throw "「$next」已被文件占用，不能创建目录。" }
        if ([IO.File]::Exists([IO.Path]::Combine($next,'managed-files.json'))) { throw "「$next」包含安装包，请不要在其中嵌套安装。" }
        $existing=$next
    }
    Plain $existing $true
    if ([PreludeLifecycle.DirectoryIdentity]::Name($existing) -ne $existing) { throw "「$existing」是短路径或映射盘符，请使用真实路径。" }
    if (!$missing.Count -and !(MaybeFree $parent)) { throw "已存在「$parent」，不会覆盖、合并或修改其权限。" }
    Assert-CanCreate $existing
    try { $risk=Get-ReplacementRisk $existing ($missing.Count -gt 0) }
    catch [InvalidOperationException] { $risk=$_.Exception.Message }
    catch { $risk="无法核对「$existing」及其上层的安全信息。" }
    return [pscustomobject]@{Path=$path; Existing=$existing; Missing=$missing; Risk=$risk; Manual=$false}
}
function Select-InstallBase {
    $local=[Environment]::GetFolderPath('LocalApplicationData')
    $recommended=$null
    foreach ($candidate in @([IO.Path]::Combine($local,'Programs'),$local,[Environment]::GetFolderPath('UserProfile'))) {
        try {
            $plan=Resolve-InstallBase $candidate
            if (!$plan.Missing.Count -and !$plan.Risk) { $recommended=$plan.Path; break }
        } catch { continue }
    }
    Write-Host ('当前 Windows 用户：'+$identity.Name)
    while ($true) {
        if ($recommended) { Write-Host ('推荐安装到：'+[IO.Path]::Combine($recommended,'ZL-Prelude\app')) }
        else { Write-Host '推荐位置均不可用或已占用，请另选本机目录。' }
        $choice=Read-Host '输入上层目录（可包含尚未创建的文件夹），回车使用推荐位置，Q 取消'
        if ($null -eq $choice -or $choice.Trim() -eq 'Q') { throw '已取消。' }
        if (!$choice.Trim()) { $choice=$recommended }
        if (!$choice) { throw '未选择可用位置。' }
        try { $plan=Resolve-InstallBase $choice }
        catch {
            Write-Host "无法使用「$choice」：$($_.Exception.GetBaseException().Message)" -ForegroundColor Yellow
            continue
        }
        if (!$plan.Risk) { return $plan }
        Write-Host ($plan.Risk+"在「$($plan.Path)」不能一键更新。") -ForegroundColor Yellow
        $answer=Read-Host 'R 重新选址，回车用推荐位置，M 继续安装并仅手动更新，Q 取消'
        if ($null -eq $answer) { throw '已取消。' }
        $answer=$answer.Trim()
        if ($answer -eq 'R') { continue }
        if ($answer -eq 'M') { $plan.Manual=$true; return $plan }
        if (!$answer -and $recommended) {
            $plan=Resolve-InstallBase $recommended
            if (!$plan.Risk -and !$plan.Missing.Count) { return $plan }
            continue
        }
        throw '已取消。'
    }
}
function Install-FirstCopy([string]$sourceRoot) {
    Add-Type -Namespace PreludeSetup -Name Directory -MemberDefinition @'
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
[DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true)]
static extern bool SetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, int kind, ref int data, uint size);
public static int CheckCreate(string path) {
    // OPEN_EXISTING on a directory, requesting FILE_ADD_SUBDIRECTORY. Never create a probe.
    using (var h=CreateFileW(path,0x84,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero))
        return h.IsInvalid ? Marshal.GetLastWin32Error() : 0;
}
public static Microsoft.Win32.SafeHandles.SafeFileHandle OpenForRollback(string path) {
    var h=CreateFileW(path,0x10080,3,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
    if (!h.IsInvalid) return h;
    var error=new System.ComponentModel.Win32Exception();
    h.Dispose();
    throw error;
}
public static void RemoveEmpty(Microsoft.Win32.SafeHandles.SafeFileHandle h) {
    // Only an identity-checked directory handle. NTFS refuses a nonempty directory.
    int yes=1;
    if(!SetFileInformationByHandle(h,4,ref yes,4)) throw new System.ComponentModel.Win32Exception();
}
[DllImport("kernel32.dll", ExactSpelling=true, SetLastError=true)]
static extern bool SetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, int kind, IntPtr data, uint size);
public static void Save(Microsoft.Win32.SafeHandles.SafeFileHandle h,string path) {
    byte[] name=System.Text.Encoding.Unicode.GetBytes(path);
    int offset=2*IntPtr.Size;
    byte[] data=new byte[offset+8+name.Length];
    // FILE_RENAME_INFO, ReplaceIfExists = FALSE, same volume only.
    Buffer.BlockCopy(BitConverter.GetBytes(name.Length),0,data,offset,4);
    Buffer.BlockCopy(name,0,data,offset+4,name.Length);
    var p=Marshal.AllocHGlobal(data.Length);
    try {
        Marshal.Copy(data,0,p,data.Length);
        if(!SetFileInformationByHandle(h,3,p,(uint)data.Length)) throw new System.ComponentModel.Win32Exception();
    } finally { Marshal.FreeHGlobal(p); }
}
[StructLayout(LayoutKind.Sequential)]
struct Security { public int Length; public IntPtr Descriptor; public int Inherit; }
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
static extern bool CreateDirectoryW(string path, ref Security security);
public static void Create(string path, byte[] descriptor) {
    // CreateDirectoryW fails atomically on collision. Never set the ACL of an existing object.
    var sa = new Security { Length = Marshal.SizeOf(typeof(Security)) };
    try {
        if (descriptor != null) {
            sa.Descriptor = Marshal.AllocHGlobal(descriptor.Length);
            Marshal.Copy(descriptor, 0, sa.Descriptor, descriptor.Length);
        }
        if (!CreateDirectoryW(path, ref sa)) throw new System.ComponentModel.Win32Exception();
    } finally { if (sa.Descriptor != IntPtr.Zero) Marshal.FreeHGlobal(sa.Descriptor); }
}
'@
    $plan=Select-InstallBase
    $base=$plan.Path
    $manual=$plan.Manual
    $parent=[IO.Path]::Combine($base,'ZL-Prelude')
    $destination=[IO.Path]::Combine($parent,'app')
    Write-Host "正在校验安装包，目标目录：$destination"
    try { $image=Get-InstallImage $sourceRoot }
    catch { throw ('安装包校验失败，请重新完整解压。'+$_.Exception.Message) }
    # Recheck the decision after the prompt and source verification. A concurrent
    # creator must never turn a missing component into an adopted existing directory.
    PinDirs $plan.Existing
    $current=Resolve-InstallBase $base
    if ($current.Existing -ine $plan.Existing -or $current.Missing.Count -ne $plan.Missing.Count) {
        throw "「$base」的目录结构已变化。未接管同名目录，请重新选择。"
    }
    if (!$manual -and $current.Risk) { throw $current.Risk }
    $outer=$current.Existing
    foreach ($next in $current.Missing) {
        Assert-CanCreate $outer
        if (!$manual) {
            $risk=Get-ReplacementRisk $outer $true
            if ($risk) { throw $risk }
        }
        New-InstallDirectory $next $false
        $outer=$next
    }
    Assert-CanCreate $base
    $installState.Existing=$current.Existing
    $installState.OuterCount=$created.Count
    if (!$manual) { Trusted $base $false $true }
    New-InstallDirectory $parent $true
    # Publish the verified second directory under its permanent name only once.
    # Its protected parent stays pinned throughout the rename. Never merge a collision.
    $stage=[IO.Path]::Combine($parent,'app.installing')
    New-InstallDirectory $stage $true
    if ($manual) { Write-InstallFile ([IO.Path]::Combine($parent,'manual-update-only')) ([byte[]]@(49)) }
    foreach ($name in $image.Keys) {
        $target=[IO.Path]::Combine($stage,$name)
        $dir=[IO.Path]::GetDirectoryName($target)
        Ensure-InstallSubdirectory $dir
        Write-InstallFile $target $image[$name]
    }
    foreach ($name in $image.Keys) {
        $data=Read-InstallFile ([IO.Path]::Combine($stage,$name))
        if ($data.Length -ne $image[$name].Length -or (Sha $data) -cne (Sha $image[$name])) {
            throw "目标文件校验失败：$name"
        }
    }
    $stageId=[PreludeNtFile]::DirectoryId($pins[$stage])
    foreach ($key in @($pins.Keys)) {
        if ($key -eq $stage -or $key.StartsWith($stage+'\',[StringComparison]::OrdinalIgnoreCase)) {
            $pins[$key].Dispose()
            $pins.Remove($key)
        }
    }
    if (!$manual) { Trusted $base $false $true }
    [IO.Directory]::Move($stage,$destination)
    foreach ($entry in $created) {
        if ($entry.Path -eq $stage -or $entry.Path.StartsWith($stage+'\',[StringComparison]::OrdinalIgnoreCase)) {
            $old=$entry.Path
            $entry.Path=$destination+$old.Substring($stage.Length)
            if ($entry.Directory) { $ownedDirs.Remove($old); $ownedDirs[$entry.Path]=$entry.Id }
        }
    }
    PinDirs $destination
    Guard ([PreludeNtFile]::DirectoryId($pins[$destination]) -ceq $stageId)
    Trusted $destination $false
    Trusted $parent $false
    if (!$manual) { Assert-UpdateLocation $destination }
    $receipt=[Text.Encoding]::UTF8.GetBytes($sid.Value+[char]10+$destination)
    Write-InstallFile ([IO.Path]::Combine($parent,'installed-app')) $receipt
    Write-Host ('目标副本校验通过，共 '+$image.Count+' 个文件。')
    $installState.App=$destination
    return $destination
}

$locked=$false
$mutex=$null
function Assert-LocalFolder([string]$Path) {
    $folder = [IO.DirectoryInfo]::new($Path)
    while ($null -ne $folder) {
        if ($folder.Exists -and ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "安装目录中存在链接，请改用独立的本地目录。"
        }
        $folder = $folder.Parent
    }
}
try {
    Import-Module (Join-Path $PSScriptRoot 'update-interlock.psm1') -Force
    $Lifecycle=Enter-AnimationLifecycle ([IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)))
    $root=$Lifecycle.Root
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    $sid=$identity.User
    if (!$sid -or [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw '请使用当前 Windows 账号正常运行安装，不要以管理员身份运行。'
    }
    . (Join-Path $PSScriptRoot '..\extension\update\transaction-win.ps1') library
    LoadNative
    PinDirs $root
    if ($root -match '\\ZL-Prelude\\app\z') {
        # Only a verified first copy may resume local preparation. Never adopt a name alone.
        $receipt=[IO.Path]::Combine([IO.Path]::GetDirectoryName($root),'installed-app')
        if ((MaybeFree $receipt) -or [Text.Encoding]::UTF8.GetString((Read-InstallFile $receipt)) -cne ($sid.Value+[char]10+$root)) {
            throw '无法确认这是当前账号安装的副本，请从独立的解压目录运行安装.bat。'
        }
        Trusted $root $false
        Trusted ([IO.Path]::GetDirectoryName($root)) $false
    } else {
        try { $targetRoot=Install-FirstCopy $root }
        catch [Security.SecurityException] { throw "安装位置的权限不再安全，请重新选址。$($_.Exception.Message)" }
        catch [Management.Automation.MethodInvocationException] {
            throw ('无法创建或复制安装文件。请改用可写的推荐位置或其他空闲目录。'+$_.Exception.GetBaseException().Message)
        }
        $targetLease=Enter-AnimationLifecycle $targetRoot
        $root=$targetLease.Root
    }
    Write-Host "今后请在此目录运行预览、配置和启动脚本：$root"
    try { Assert-UpdateLocation $root }
    catch [Security.SecurityException], [InvalidOperationException] { Write-Host '此位置仅支持手动更新。' -ForegroundColor Yellow }
    $origin=Get-Location
    $oldCwd=[Environment]::CurrentDirectory
    $oldTemp=$env:TEMP
    $oldTmp=$env:TMP
    if ($installState.App) { $installState.HandedOff=$true }
    Set-Location -LiteralPath $root
    [Environment]::CurrentDirectory=$root
    $win=Join-Path $root 'Windows'
    $temp=Join-Path $win 'runtime-temp'
    Assert-LocalFolder $root
    foreach ($path in @($win,$temp)) {
        Assert-LocalFolder $path
        if ($installState.App) { New-InstallDirectory $path $false }
        else { [void][IO.Directory]::CreateDirectory($path) }
        Assert-LocalFolder $path
    }
    $env:TEMP=$temp
    $env:TMP=$temp
    $env:NODE_DISABLE_COMPILE_CACHE='1'
    $env:NODE_OPTIONS=''
    $env:NODE_PATH=''
    $env:PSModuleAnalysisCachePath='NUL'
    $mutex = New-Object Threading.Mutex($false, 'Local\ZL-Prelude-Windows-Prepare-Wallpaper')
    try { $locked=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked=$true }
    if (!$locked) { throw '另一个安装程序正在运行，请稍后重试。' }
    $session = Join-Path $temp ('i-'+[guid]::NewGuid().ToString('N').Substring(0,10))
    if ($installState.App) { New-InstallDirectory $session $false }
    else { [void][IO.Directory]::CreateDirectory($session) }
    $report=Join-Path $session 'check.json'
    Write-Host 'ZL-Prelude-Windows v1.1.4  |  Zl-Ai-Yt  |  非官方工具，仅限个人非商业使用。'
    Write-Host '安装会从本机 ChatGPT 读取图标和启动标志。仅互动场景需要复制本机 Wallpaper Engine 播放组件。'
    Write-Host '首次设置仅尝试导入当前主屏壁纸。此步骤不会更改快捷方式。'
    $hostFile=Join-Path $root 'extension\startup-host.exe'
    $probe=Start-Process -FilePath $hostFile -WorkingDirectory $root -ArgumentList ('--check-only --report "'+$report+'"') -WindowStyle Hidden -Wait -PassThru
    if ($probe.ExitCode -ne 0 -or !(Test-Path -LiteralPath $report -PathType Leaf)) {
        if (Test-Path -LiteralPath $report -PathType Leaf) {
            $diagnostic=Get-Content -LiteralPath $report -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($diagnostic.error -like '*ChatGPT 主入口*') { throw ([string]$diagnostic.error) }
        }
        throw '启动器检查失败。请确认已安装 Windows 版 ChatGPT，并将完整压缩包解压到较短的本地路径。'
    }
    $node=(Get-Content -LiteralPath $report -Encoding UTF8 -Raw | ConvertFrom-Json).target.nodePath
    if (!$node -or !(Test-Path -LiteralPath $node -PathType Leaf)) {throw '找不到 ChatGPT 自带的 Node 运行环境。'}
    $script=Join-Path $root 'tools\setup-local.mjs'
    & $node $script $session
    $result=$LASTEXITCODE
    $mediaOnly=$false
    if ($result -eq 12) {
        $choice=''
        if (!$env:ZL_PRELUDE_WINDOWS_SETUP_NO_PAUSE) {
            $choice=Read-Host '输入含 wallpaper64.exe 的 Wallpaper Engine 安装目录，直接回车则跳过'
            if ($null -eq $choice) { throw '已取消。' }
        }
        if ($choice.Trim()) {
            $env:WALLPAPER_ENGINE_DIR=$choice.Trim().Trim('"')
            & $node $script $session
            $result=$LASTEXITCODE
            if ($result -eq 12) { throw '所选目录缺少 wallpaper64.exe。请核对目录，或回车跳过引擎。' }
        } else {
            $mediaOnly=$true
            & $node $script $session --media-only
            $result=$LASTEXITCODE
        }
    }
    if ($result -eq 0) {
        $prepared=$true
        if ($mediaOnly) {
            Write-Host '安装完成，图片和视频可用。已跳过 Wallpaper Engine。'
            Write-Host "如需互动场景，可稍后通过 Steam 安装 Wallpaper Engine，再运行 $root\安装.bat 补齐组件。"
        }
        Write-Host "准备完成。请在安装目录运行「$root\修改图片配置.bat」导入素材，不要使用解压目录中的同名脚本。" -ForegroundColor Green
        Write-Host "在同一目录运行「预览动画.bat」查看效果。需要接入快捷方式时再运行「启动动画.bat」。"
    }
    exit $result
} catch {
    Write-Host ('安装未完成。'+$_.Exception.Message) -ForegroundColor Red
    exit 1
} finally {
    try {
        if ($locked) {$mutex.ReleaseMutex()}
        if ($mutex) {$mutex.Dispose()}
    } finally {
        if (!$prepared -and $created.Count) {
            if ($installState.HandedOff) {
                [Environment]::CurrentDirectory=$oldCwd
                Set-Location -LiteralPath $origin.Path
                $env:TEMP=$oldTemp
                $env:TMP=$oldTmp
            }
            Undo-FirstCopy
        }
        foreach ($entry in $pins.Values) { $entry.Dispose() }
        if ($targetLease) { Exit-AnimationLifecycle $targetLease }
        if ($Lifecycle) { Exit-AnimationLifecycle $Lifecycle }
    }
}
