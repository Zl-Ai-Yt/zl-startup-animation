$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'update-interlock.psm1')

function Assert-AnimationSafePath {
    param([Parameter(Mandatory=$true)][string]$Path, [string[]]$AllowedRoots, [switch]$AllowMissing, [switch]$SkipHardLinks)
    if ($Path -match '[\x00-\x1f]' -or -not [IO.Path]::IsPathRooted($Path) -or $Path.StartsWith('\\?\')) { throw ('无效的完整路径：' + $Path) }
    $Full = [IO.Path]::GetFullPath($Path)
    if ($AllowedRoots) {
        $Allowed = $false
        foreach ($Root in $AllowedRoots) {
            $RootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
            if ($Full.Equals($RootFull, [StringComparison]::OrdinalIgnoreCase) -or $Full.StartsWith($RootFull + '\', [StringComparison]::OrdinalIgnoreCase)) { $Allowed = $true; break }
        }
        if (-not $Allowed) { throw ('路径超出允许范围：' + $Full) }
    }
    $Current = $Full
    while ($Current) {
        if (Test-Path -LiteralPath $Current) {
            $Item = Get-Item -LiteralPath $Current -Force
            if (($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw ('拒绝修改联接或符号链接路径：' + $Current) }
            if (-not $Item.PSIsContainer -and -not $SkipHardLinks) {
                if ('PreludeLifecycle.DirectoryIdentity' -as [type]) {
                    $single=[PreludeLifecycle.DirectoryIdentity]::SingleLink($Current)
                } else {
                    # Standalone, read-only checks may run before lifecycle initialization.
                    $links=@(& (Join-Path $env:SystemRoot 'System32\fsutil.exe') hardlink list $Current 2>$null)
                    $single=$LASTEXITCODE -eq 0 -and $links.Count -eq 1
                }
                if (!$single) { throw ('无法确认文件独立，或文件有多个硬链接：' + $Current) }
            }
        } elseif ($Current -eq $Full -and -not $AllowMissing) { throw ('路径不存在：' + $Full) }
        $Parent = Split-Path -Parent $Current
        if ($Parent -eq $Current) { break }
        $Current = $Parent
    }
    return $Full
}

function Get-AnimationLocations {
    $Roaming = [Environment]::GetFolderPath('ApplicationData')
    return @{ Desktop = [Environment]::GetFolderPath('DesktopDirectory'); CommonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory'); Programs = [Environment]::GetFolderPath('Programs'); Taskbar = (Join-Path $Roaming 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar') }
}

function New-AnimationDirectory([string]$Path, [string[]]$AllowedRoots) {
    $Path = Assert-AnimationSafePath -Path $Path -AllowedRoots $AllowedRoots -AllowMissing
    if (-not (Test-Path -LiteralPath $Path)) { [IO.Directory]::CreateDirectory($Path) | Out-Null }
    Assert-AnimationSafePath -Path $Path -AllowedRoots $AllowedRoots | Out-Null
}

function Get-AnimationHash([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }

function Move-AnimationOwnedTemp([string]$Path, [string[]]$AllowedRoots, [string]$PackageRoot, [string]$Trash) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Assert-AnimationSafePath -Path $Path -AllowedRoots $AllowedRoots | Out-Null
    if (-not $Trash) { $Trash=New-AnimationTrash $PackageRoot '原子写入临时文件' }
    $Destination=Join-Path $Trash (([guid]::NewGuid().ToString('N').Substring(0,12))+'.tmp')
    Assert-AnimationSafePath -Path $Destination -AllowedRoots @((Get-AnimationTrashRoot $PackageRoot)) -AllowMissing | Out-Null
    Move-Item -LiteralPath $Path -Destination $Destination
    $MapPath=Join-Path $Trash '临时文件来源.json'
    $Records=@();if(Test-Path -LiteralPath $MapPath){Assert-AnimationSafePath -Path $MapPath -AllowedRoots @((Get-AnimationTrashRoot $PackageRoot)) | Out-Null;$Records=@(Get-Content -LiteralPath $MapPath -Raw -Encoding UTF8 | ConvertFrom-Json)}
    $Records+= [pscustomobject]@{source=$Path;destination=$Destination}
    Write-AnimationJson $MapPath $Records $PackageRoot
}

function Write-AnimationAtomicFile {
    param([string]$Path,[byte[]]$Bytes,[string[]]$AllowedRoots,[string]$PackageRoot,[string]$ExpectedHash,[string]$TempPath)
    Assert-AnimationSafePath -Path $Path -AllowedRoots $AllowedRoots -AllowMissing | Out-Null
    if (-not $TempPath) {$TempPath=Join-Path (Split-Path -Parent $Path) ('.codex-animation-'+[guid]::NewGuid().ToString('N')+'.tmp')}
    Assert-AnimationSafePath -Path $TempPath -AllowedRoots $AllowedRoots -AllowMissing | Out-Null
    if (-not (Test-AnimationSamePath (Split-Path -Parent $TempPath) (Split-Path -Parent $Path))) {throw '原子临时文件必须与目标位于同一目录。'}
    $Created=$false
    try {
        $Stream=New-Object IO.FileStream($TempPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        $Created=$true
        try {$Stream.Write($Bytes,0,$Bytes.Length);$Stream.Flush($true)} finally {$Stream.Dispose()}
        Assert-AnimationSafePath -Path $TempPath -AllowedRoots $AllowedRoots | Out-Null
        Assert-AnimationSafePath -Path $Path -AllowedRoots $AllowedRoots -AllowMissing | Out-Null
        if ($ExpectedHash) {
            if (-not (Test-Path -LiteralPath $Path) -or (Get-AnimationHash $Path) -ne $ExpectedHash) {throw ('目标在写入期间发生变化，未覆盖：'+$Path)}
            # Refuse a non-atomic fallback: the original remains intact if Replace fails.
            [IO.File]::Replace($TempPath,$Path,[NullString]::Value)
        } else {
            if (Test-Path -LiteralPath $Path) {throw ('目标在写入期间被创建，未覆盖：'+$Path)}
            [IO.File]::Move($TempPath,$Path)
        }
    } finally {
        if ($Created -and (Test-Path -LiteralPath $TempPath)) {
            try {Move-AnimationOwnedTemp $TempPath $AllowedRoots $PackageRoot $null}
            catch {Write-Warning ('本次临时文件归集失败：'+$TempPath+'；'+$_.Exception.Message)}
        }
    }
}

function Write-AnimationJson([string]$Path, $Value, [string]$PackageRoot) {
    $WritableRoots=@($PackageRoot,(Get-AnimationTrashRoot $PackageRoot))
    Assert-AnimationSafePath -Path $Path -AllowedRoots $WritableRoots -AllowMissing | Out-Null
    $Encoding=New-Object Text.UTF8Encoding($true)
    $Bytes=$Encoding.GetPreamble()+$Encoding.GetBytes(($Value | ConvertTo-Json -Depth 20))
    $Expected=if(Test-Path -LiteralPath $Path){Get-AnimationHash $Path}else{$null}
    Write-AnimationAtomicFile -Path $Path -Bytes $Bytes -AllowedRoots $WritableRoots -PackageRoot $PackageRoot -ExpectedHash $Expected
}

function Get-AnimationLinkFiles([string]$Directory, [bool]$Recurse, $Warnings) {
    if (-not (Test-Path -LiteralPath $Directory)) { return }
    try { Assert-AnimationSafePath -Path $Directory | Out-Null } catch { $Warnings.Add($_.Exception.Message); return }
    $Queue = New-Object 'Collections.Generic.Queue[string]'
    $Queue.Enqueue($Directory)
    while ($Queue.Count) {
        $Current = $Queue.Dequeue()
        try { $Items = @(Get-ChildItem -LiteralPath $Current -Force -ErrorAction Stop) }
        catch { $Warnings.Add(('无法读取入口目录：' + $Current)); continue }
        foreach ($Item in $Items) {
            if (($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $Warnings.Add(('跳过链接路径：' + $Item.FullName)); continue }
            if ($Item.PSIsContainer) { if ($Recurse) { $Queue.Enqueue($Item.FullName) }; continue }
            if ($Item.Extension -eq '.lnk') { $Item.FullName }
        }
    }
}

function Test-AnimationSamePath([string]$Left, [string]$Right) {
    if (-not $Left -or -not $Right) { return $false }
    try { return [IO.Path]::GetFullPath($Left).Equals([IO.Path]::GetFullPath($Right), [StringComparison]::OrdinalIgnoreCase) } catch { return $false }
}

function Get-AnimationVerifiedTarget {
    param([Parameter(Mandatory=$true)][string]$PackageRoot, [switch]$VerifyLegacy)
    $Launcher=Assert-AnimationSafePath -Path (Join-Path $PackageRoot 'extension\startup-host.exe') -AllowedRoots @($PackageRoot)
    $Runtime=Join-Path $PackageRoot 'Windows\runtime-temp'
    New-AnimationDirectory $Runtime @($PackageRoot)
    $Cache=Assert-AnimationSafePath -Path (Join-Path $Runtime 'install-discovery.json') -AllowedRoots @($PackageRoot) -AllowMissing
    # A failed probe must never consume a previous successful discovery report.
    $Report=Join-Path $Runtime ('discovery-'+[guid]::NewGuid().ToString('N')+'.tmp')
    $Options=if($VerifyLegacy){'--installed-entry --check-only'}else{'--check-only'}
    try {
        $Check=Start-Process -FilePath $Launcher -WorkingDirectory $PackageRoot -ArgumentList ($Options+' --report "'+$Report+'"') -Wait -PassThru -WindowStyle Hidden
        Assert-AnimationSafePath -Path $Report -AllowedRoots @($Runtime) | Out-Null
        $Info=Get-Content -LiteralPath $Report -Raw -Encoding UTF8 | ConvertFrom-Json
        if($Check.ExitCode -ne 0 -or $Info.exitCode -ne 0){
            if($Info.error){throw ([string]$Info.error)}
            throw '无法验证 ChatGPT 的安装与签名。'
        }
        if($Info.schema -ne 1 -or $Info.product -cne 'ZL-Prelude-Windows' -or $Info.launcher -cne 'native' -or
           $Info.packageRoot -ine $PackageRoot -or $null -eq $Info.targetVerifiedMs -or
           ($null -eq $Info.signatureVerifiedMs -and $null -eq $Info.signatureCachedMs) -or
           $Info.target.mode -cne 'installed' -or $Info.target.appId -cne 'OpenAI.Codex_2p2nqsd0c76g0!App' -or
           !$Info.target.executable -or ($VerifyLegacy -and ($Info.legacyTargetVerified -ne $true -or $null -eq $Info.signatureVerifiedMs))){
            throw '未能验证 ChatGPT 主入口 App 或旧安装记录，已停止。'
        }
        if(Test-Path -LiteralPath $Cache){[IO.File]::Replace($Report,$Cache,[NullString]::Value)}
        else{[IO.File]::Move($Report,$Cache)}
        return [pscustomobject]@{mode='installed';appId=$Info.target.appId;executable=$Info.target.executable}
    } finally {
        if(Test-Path -LiteralPath $Report){Move-AnimationOwnedTemp $Report @($Runtime) $PackageRoot $null}
    }
}

function Resolve-AnimationInstalledTarget($Existing, $Target, $PackageRoot, $StatePath, $ExpectedHash, [switch]$CheckOnly) {
    if ($Existing.target.mode -cne 'installed' -or $Target.mode -cne 'installed' -or $Target.appId -cne 'OpenAI.Codex_2p2nqsd0c76g0!App') {
        throw 'ChatGPT 主入口不匹配，已停止。'
    }
    # A normal Store update may change the executable path without changing the main ID.
    if ($Existing.target.appId -ceq $Target.appId) { return $false }
    if ($Existing.target.appId -cne 'OpenAI.Codex_2p2nqsd0c76g0!Skydive' -or $Existing.target.executable -ine $Target.executable) {
        throw '已安装的目标与当前 ChatGPT 不匹配，未更改安装记录。'
    }
    # The native host re-reads the state and re-verifies the registered package,
    # both manifest entries, exact path and signature. Never trust caller data alone.
    $Verified=Get-AnimationVerifiedTarget -PackageRoot $PackageRoot -VerifyLegacy
    if ($Verified.executable -ine $Existing.target.executable -or (Get-AnimationHash $StatePath) -ne $ExpectedHash) {
        throw '验证期间安装信息发生变化，未覆盖。'
    }
    if ($CheckOnly) { return $true }
    $Existing.target.appId=$Verified.appId
    $Encoding=New-Object Text.UTF8Encoding($true)
    $Bytes=$Encoding.GetPreamble()+$Encoding.GetBytes(($Existing | ConvertTo-Json -Depth 32))
    Write-AnimationAtomicFile -Path $StatePath -Bytes $Bytes -AllowedRoots @($PackageRoot) -PackageRoot $PackageRoot -ExpectedHash $ExpectedHash
    return $false
}

function Test-AnimationShortcutTarget($Shortcut, [string]$Path, $Target, $PropertyReader) {
    if (Test-AnimationSamePath $Shortcut.TargetPath $Target.executable) {
        # A direct executable may launch a separate profile through its arguments.
        return [string]::IsNullOrWhiteSpace([string]$Shortcut.Arguments)
    }
    if ($Target.appId) {
        $Explorer = Join-Path $env:SystemRoot 'explorer.exe'
        if ((Test-AnimationSamePath $Shortcut.TargetPath $Explorer) -and $Shortcut.Arguments -match '^\s*"?shell:AppsFolder\\([^"\s]+)"?\s*$' -and $Matches[1].Equals([string]$Target.appId, [StringComparison]::OrdinalIgnoreCase)) { return $true }
        $Properties = & $PropertyReader $Path
        # An AppUserModelID alone is mutable metadata; never redirect an unrelated executable solely on that basis.
        if ($Properties.parsingPath -and ([string]$Properties.parsingPath) -match '^(?i)(?:shell:AppsFolder\\|::\{4234d49b-0245-4df3-b780-3893943456e1\}\\)' -and ([string]$Properties.parsingPath).TrimEnd('\').EndsWith('\' + $Target.appId, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Test-AnimationDesktopAlias($Shortcut, [string]$Path, $Target, $AppProfile) {
    if ($Target.mode -ne 'installed' -or
        [IO.Path]::GetFileNameWithoutExtension($Path) -notmatch '^(?i:ChatGPT|Codex)$' -or
        -not [string]::IsNullOrWhiteSpace([string]$Shortcut.Arguments) -or
        [IO.Path]::GetFileName([string]$Shortcut.TargetPath) -ine [string]$AppProfile.package.executable) { return $false }
    try {
        $Source = Assert-AnimationSafePath -Path $Shortcut.TargetPath -SkipHardLinks
        # Copied ChatGPT executables can use the ordinary account when no isolation
        # arguments are supplied. Read metadata only; launch the verified Target.
        return [Diagnostics.FileVersionInfo]::GetVersionInfo($Source).ProductName -ceq [string]$AppProfile.package.productName
    } catch { return $false }
}

function Get-AnimationShortcutPlan {
    param([Parameter(Mandatory=$true)][string]$PackageRoot, [Parameter(Mandatory=$true)]$Target, [hashtable]$Locations, [scriptblock]$ShellFactory, [scriptblock]$PropertyReader)
    $PackageRoot = Assert-AnimationSafePath -Path $PackageRoot
    # Read the target profile only after the entrypoint holds the lifecycle lock.
    $profilePath=Assert-AnimationSafePath -Path (Join-Path $PackageRoot 'extension\app-profile.json') -AllowedRoots @($PackageRoot)
    $AppProfile=Get-Content -LiteralPath $profilePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $Locations) { $Locations = Get-AnimationLocations }
    if (-not $ShellFactory) { $ShellFactory = { New-Object -ComObject WScript.Shell } }
    if (-not $PropertyReader) { $PropertyReader = { param($LinkPath) $App = New-Object -ComObject Shell.Application; $Item = $App.Namespace((Split-Path -Parent $LinkPath)).ParseName((Split-Path -Leaf $LinkPath)); return @{appId=$Item.ExtendedProperty('System.AppUserModel.ID');parsingPath=$Item.ExtendedProperty('System.Link.TargetParsingPath')} } }
    foreach ($Key in @('Desktop','Programs','Taskbar')) {
        if (-not $Locations[$Key]) { throw ('缺少入口目录：' + $Key) }
        Assert-AnimationSafePath -Path $Locations[$Key] -AllowMissing | Out-Null
    }
    # Windows-only build: the registered (packaged) ChatGPT desktop app, started by the native launcher.
    if ($Target.mode -cne 'installed' -or $Target.appId -cne 'OpenAI.Codex_2p2nqsd0c76g0!App') { throw '仅支持已验证的 ChatGPT 主入口 App。' }
    $RequiredLaunchFiles = @('extension\startup-host.exe')
    foreach ($Relative in $RequiredLaunchFiles) { Assert-AnimationSafePath -Path (Join-Path $PackageRoot $Relative) -AllowedRoots @($PackageRoot) | Out-Null }
    $Shell = & $ShellFactory
    $Warnings = New-Object 'Collections.Generic.List[string]'
    $BlockedDesktop = New-Object 'Collections.Generic.List[string]'
    $Entries = New-Object 'Collections.Generic.List[object]'
    $Seen = @{}
    foreach ($Key in @('Desktop','Programs','Taskbar')) {
        foreach ($Path in @(Get-AnimationLinkFiles -Directory $Locations[$Key] -Recurse ($Key -eq 'Programs') -Warnings $Warnings)) {
            if ($Seen.ContainsKey($Path.ToLowerInvariant())) { continue }; $Seen[$Path.ToLowerInvariant()] = $true
            try {
                Assert-AnimationSafePath -Path $Path -AllowedRoots @($Locations.Values) | Out-Null
                $Shortcut = $Shell.CreateShortcut($Path)
                $MatchesTarget = Test-AnimationShortcutTarget -Shortcut $Shortcut -Path $Path -Target $Target -PropertyReader $PropertyReader
                if (-not $MatchesTarget -and $Key -eq 'Desktop') { $MatchesTarget = Test-AnimationDesktopAlias -Shortcut $Shortcut -Path $Path -Target $Target -AppProfile $AppProfile }
                if (-not $MatchesTarget) { continue }
                if ((Get-Item -LiteralPath $Path -Force).IsReadOnly) {
                    $Warnings.Add(('入口只读，无法安装：' + $Path))
                    if ($Key -eq 'Desktop') { $BlockedDesktop.Add($Path) }
                    continue
                }
                $SourceTarget = [string]$Shortcut.TargetPath
                if ([IO.Path]::GetFileName($SourceTarget) -ieq 'explorer.exe') { $SourceTarget = $Target.executable }
                $Entries.Add([pscustomobject]@{path=$Path;kind='modified';location=$Key;originalHash=(Get-AnimationHash $Path);sourceTarget=$SourceTarget;icon=[string]$Shortcut.IconLocation;hotkey=[string]$Shortcut.Hotkey;description=[string]$Shortcut.Description})
            } catch { $Warnings.Add(('跳过无法安全识别的入口：' + $Path + '；' + $_.Exception.Message)) }
        }
    }
    if (-not @($Entries | Where-Object { $_.location -eq 'Desktop' }).Count) {
        if ($BlockedDesktop.Count) { throw ('已有桌面入口为只读，未创建重复图标：' + ($BlockedDesktop -join '；')) }
        # Public desktop icons are also visible. Never create a second entry or
        # change an all-users shortcut as part of this current-user installation.
        if ($Locations.CommonDesktop -and -not (Test-AnimationSamePath $Locations.CommonDesktop $Locations.Desktop)) {
            foreach ($PublicPath in @(Get-AnimationLinkFiles -Directory $Locations.CommonDesktop -Recurse $false -Warnings $Warnings)) {
                $PublicMatch = [IO.Path]::GetFileName($PublicPath) -ieq 'ChatGPT.lnk'
                try {
                    Assert-AnimationSafePath -Path $PublicPath -AllowedRoots @($Locations.CommonDesktop) | Out-Null
                    $PublicShortcut = $Shell.CreateShortcut($PublicPath)
                    if (Test-AnimationShortcutTarget -Shortcut $PublicShortcut -Path $PublicPath -Target $Target -PropertyReader $PropertyReader) { $PublicMatch = $true }
                    if (Test-AnimationDesktopAlias -Shortcut $PublicShortcut -Path $PublicPath -Target $Target -AppProfile $AppProfile) { $PublicMatch = $true }
                } catch { $Warnings.Add(('无法确认公共桌面入口：' + $PublicPath)) }
                if ($PublicMatch) { throw ('公共桌面已有相关图标，未创建重复入口，也未修改所有用户的快捷方式。请先将该入口移到自己的桌面，再安装：' + $PublicPath) }
            }
        }
        $Candidate = Join-Path $Locations.Desktop 'ChatGPT.lnk'
        if (Test-Path -LiteralPath $Candidate) { throw ('桌面已有 ChatGPT 图标，但无法确认它属于所选 ChatGPT，未覆盖或创建重复图标：' + $Candidate) }
        Assert-AnimationSafePath -Path $Candidate -AllowedRoots @($Locations.Values) -AllowMissing | Out-Null
        $Entries.Add([pscustomobject]@{path=$Candidate;kind='created';location='Desktop';originalHash=$null;sourceTarget=$Target.executable;icon=($Target.executable + ',0');hotkey='';description='ChatGPT 启动动画'})
    }
    return [pscustomobject]@{packageRoot=$PackageRoot;target=$Target;locations=$Locations;entries=@($Entries.ToArray());warnings=@($Warnings.ToArray())}
}

function Assert-AnimationState($State, [string]$PackageRoot, [hashtable]$Locations) {
    if ($State.version -ne 1 -or -not (Test-AnimationSamePath $State.packageRoot $PackageRoot) -or $State.id -notmatch '^[a-f0-9]{32}$') { throw '安装记录无效，或动画目录已经移动。请在原目录恢复。' }
    foreach ($Entry in @($State.entries)) {
        if ($Entry.kind -notin @('created','modified') -or $Entry.installedHash -notmatch '^[A-Fa-f0-9]{64}$' -or [IO.Path]::GetExtension($Entry.path) -ne '.lnk') { throw '安装入口记录无效。' }
        Assert-AnimationSafePath -Path $Entry.path -AllowedRoots @($Locations.Values) -AllowMissing | Out-Null
        foreach ($Temp in @($Entry.temp,$Entry.restoreTemp)) {
            if (-not $Temp -or -not (Test-AnimationSamePath (Split-Path -Parent $Temp) (Split-Path -Parent $Entry.path)) -or
                (Split-Path -Leaf $Temp) -notmatch ('^\.codex-animation-'+[regex]::Escape($State.id)+'-[0-9]{4}(?:-restore)?\.tmp$')) {throw '安装临时文件记录无效。'}
            Assert-AnimationSafePath -Path $Temp -AllowedRoots @($Locations.Values) -AllowMissing | Out-Null
        }
        if ($Entry.kind -eq 'modified') {
            $Backup = Assert-AnimationSafePath -Path $Entry.backup -AllowedRoots @((Join-Path $PackageRoot 'Windows\installation\backups'))
            if ($Entry.originalHash -notmatch '^[A-Fa-f0-9]{64}$' -or (Get-AnimationHash $Backup) -ne $Entry.originalHash) { throw ('原快捷方式备份不完整：' + $Entry.path) }
        }
    }
}

function Get-AnimationTrashRoot([string]$PackageRoot) {
    $PackageRoot=Assert-AnimationSafePath -Path $PackageRoot
    $Parent=Split-Path -Parent $PackageRoot.TrimEnd('\')
    if (-not $Parent) { throw '动画包必须位于独立目录中，不能使用磁盘根目录。' }
    # Only this fixed sibling subtree is writable; the package parent itself is
    # never an allowed root. Check ancestors to reject junctions and symlinks.
    $TrashRoot=Join-Path $Parent '待删除\安装记录'
    return (Assert-AnimationSafePath -Path $TrashRoot -AllowMissing)
}

function New-AnimationTrash([string]$PackageRoot, [string]$Label) {
    if ($Label -notmatch '^[\p{L}\p{N}_-]+$') { throw '归集目录标签无效。' }
    $TrashRoot=Get-AnimationTrashRoot $PackageRoot
    $Path = Join-Path $TrashRoot ($Label + '-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8))
    New-AnimationDirectory -Path $Path -AllowedRoots @($TrashRoot)
    return $Path
}

function Move-AnimationResidual([string]$Path, [string]$Trash, [string]$PackageRoot) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Assert-AnimationSafePath -Path $Path -AllowedRoots @($PackageRoot) | Out-Null
    if ((Get-Item -LiteralPath $Path -Force).PSIsContainer) {
        $Queue=New-Object 'Collections.Generic.Queue[string]';$Queue.Enqueue($Path)
        while($Queue.Count){$Current=$Queue.Dequeue();foreach($Item in @(Get-ChildItem -LiteralPath $Current -Force)){Assert-AnimationSafePath -Path $Item.FullName -AllowedRoots @($PackageRoot) | Out-Null;if($Item.PSIsContainer){$Queue.Enqueue($Item.FullName)}}}
    }
    $Destination = Join-Path $Trash (Split-Path -Leaf $Path)
    Assert-AnimationSafePath -Path $Destination -AllowedRoots @((Get-AnimationTrashRoot $PackageRoot)) -AllowMissing | Out-Null
    if (Test-Path -LiteralPath $Destination) { throw ('归集目标已存在：' + $Destination) }
    Move-Item -LiteralPath $Path -Destination $Destination
}

# Is the shortcut at this path still the entry this package installed? The recorded hash cannot
# answer that alone: the Windows shell rewrites a .lnk on its own when the shortcut is started
# or shown (it refreshes the target's times it keeps in the link header), so the bytes change
# while the shortcut stays the same. It is still ours when it starts this package's launcher as
# the installed entry. Check the target directly so a shell metadata update
# cannot prevent restoration of the original shortcut.
function Test-AnimationOwnShortcut([string]$Path, [string]$PackageRoot) {
    try {
        $Shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)
        return (Test-AnimationSamePath ([string]$Shortcut.TargetPath) (Join-Path $PackageRoot 'extension\startup-host.exe')) -and
            (([string]$Shortcut.Arguments) -match '(^|\s)--installed-entry(\s|$)')
    } catch { return $false }
}

function Restore-AnimationEntries($State, [string]$PackageRoot, [hashtable]$Locations, [string]$Trash) {
    Assert-AnimationState -State $State -PackageRoot $PackageRoot -Locations $Locations
    $Conflicts = New-Object 'Collections.Generic.List[string]'
    foreach ($Entry in @($State.entries)) {
        foreach ($Temp in @($Entry.temp,$Entry.restoreTemp)) {
            if (Test-Path -LiteralPath $Temp) {try {Move-AnimationOwnedTemp $Temp @($Locations.Values) $PackageRoot $Trash} catch {$Conflicts.Add(('临时文件尚未归集：'+$Temp+'；'+$_.Exception.Message))}}
        }
        $CurrentHash = if (Test-Path -LiteralPath $Entry.path) { Get-AnimationHash $Entry.path } else { $null }
        if ($Entry.kind -eq 'modified' -and $CurrentHash -eq $Entry.originalHash) { $Entry.status='restored'; continue }
        if (-not $CurrentHash -and $Entry.kind -eq 'created') { $Entry.status='restored'; continue }
        # Different bytes are not yet somebody else's shortcut: Windows rewrites a .lnk by itself
        # (see Test-AnimationOwnShortcut). Only an entry that no longer starts this package's
        # launcher is left alone.
        if ($CurrentHash -ne $Entry.installedHash -and -not (Test-AnimationOwnShortcut $Entry.path $PackageRoot)) { $Entry.status='conflict'; $Conflicts.Add($Entry.path); continue }
        try {
            if ($Entry.kind -eq 'modified') {
                Assert-AnimationSafePath -Path $Entry.path -AllowedRoots @($Locations.Values) | Out-Null
                Write-AnimationAtomicFile -Path $Entry.path -Bytes ([IO.File]::ReadAllBytes($Entry.backup)) -AllowedRoots @($Locations.Values) -PackageRoot $PackageRoot -ExpectedHash $CurrentHash -TempPath $Entry.restoreTemp
                if ((Get-AnimationHash $Entry.path) -ne $Entry.originalHash) { throw '恢复后的快捷方式校验失败。' }
            } else {
                $Destination = Join-Path $Trash (([guid]::NewGuid().ToString('N').Substring(0,12))+'.lnk')
                Assert-AnimationSafePath -Path $Destination -AllowedRoots @((Get-AnimationTrashRoot $PackageRoot)) -AllowMissing | Out-Null
                Move-Item -LiteralPath $Entry.path -Destination $Destination
            }
            $Entry.status='restored'
        } catch { $Entry.status='conflict'; $Conflicts.Add($Entry.path + '；' + $_.Exception.Message) }
    }
    return @($Conflicts.ToArray())
}

function Invoke-AnimationShortcutInstallCore {
    param([Parameter(Mandatory=$true)][string]$PackageRoot, [Parameter(Mandatory=$true)]$Target, [hashtable]$Locations, [switch]$CheckOnly, [scriptblock]$ShellFactory, [scriptblock]$PropertyReader)
    $PackageRoot=Assert-AnimationSafePath -Path $PackageRoot
    if(-not $Locations){$Locations=Get-AnimationLocations}
    $InstallRoot=Join-Path $PackageRoot 'Windows\installation'; $StatePath=Join-Path $InstallRoot 'state.json'; $JournalPath=Join-Path $InstallRoot 'pending.json'
    Assert-AnimationSafePath -Path $InstallRoot -AllowedRoots @($PackageRoot) -AllowMissing | Out-Null
    foreach ($Path in @($StatePath,$JournalPath)) { Assert-AnimationSafePath -Path $Path -AllowedRoots @($PackageRoot) -AllowMissing | Out-Null }
    if ($CheckOnly -and (Test-Path -LiteralPath $StatePath)) {
        $StateHash=Get-AnimationHash $StatePath
        $Existing=Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-AnimationState -State $Existing -PackageRoot $PackageRoot -Locations $Locations
        if($Existing.active){
            $PendingMigration=Resolve-AnimationInstalledTarget $Existing $Target $PackageRoot $StatePath $StateHash -CheckOnly
            return [pscustomobject]@{checkOnly=$true;installed=$true;alreadyInstalled=$true;state=$Existing;migrationPending=$PendingMigration}
        }
    }
    if($CheckOnly){$Plan=Get-AnimationShortcutPlan -PackageRoot $PackageRoot -Target $Target -Locations $Locations -ShellFactory $ShellFactory -PropertyReader $PropertyReader;return [pscustomobject]@{checkOnly=$true;installed=$false;plan=$Plan;pendingRecovery=(Test-Path -LiteralPath $JournalPath)}}
    $TrashRoot=Get-AnimationTrashRoot $PackageRoot
    New-AnimationDirectory -Path $TrashRoot -AllowedRoots @($TrashRoot)
    if (Test-Path -LiteralPath $JournalPath) {
        $Pending=Get-Content -LiteralPath $JournalPath -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-AnimationState -State $Pending -PackageRoot $PackageRoot -Locations $Locations
        $Committed=$false
        if (Test-Path -LiteralPath $StatePath) { $Existing=Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json; $Committed=($Existing.id -eq $Pending.id -and $Existing.active) }
        $Trash=New-AnimationTrash $PackageRoot '安装事务恢复'
        if (-not $Committed) { $Conflicts=@(Restore-AnimationEntries $Pending $PackageRoot $Locations $Trash); if ($Conflicts.Count) { throw ('上次安装恢复存在冲突：' + ($Conflicts -join '；')) } }
        Move-AnimationResidual $JournalPath $Trash $PackageRoot
        if(-not $Committed){Move-AnimationResidual $InstallRoot $Trash $PackageRoot}
        else{Move-AnimationResidual (Join-Path $InstallRoot 'staged') $Trash $PackageRoot}
    }
    if (Test-Path -LiteralPath $StatePath) {
        $StateHash=Get-AnimationHash $StatePath
        $Existing=Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-AnimationState -State $Existing -PackageRoot $PackageRoot -Locations $Locations
        if ($Existing.active) {
            $null=Resolve-AnimationInstalledTarget $Existing $Target $PackageRoot $StatePath $StateHash
            $Conflicts=@($Existing.entries | Where-Object { -not (Test-Path -LiteralPath $_.path) -or ((Get-AnimationHash $_.path) -ne $_.installedHash -and -not (Test-AnimationOwnShortcut $_.path $PackageRoot)) } | ForEach-Object { $_.path })
            return [pscustomobject]@{installed=$true;alreadyInstalled=$true;state=$Existing;conflicts=$Conflicts;warnings=@($Existing.warnings)}
        }
        if (@($Existing.entries | Where-Object {$_.status -eq 'conflict'}).Count) { throw '卸载仍有入口冲突；保留了原始备份，请先处理冲突后重试删除动画。' }
        $Trash=New-AnimationTrash $PackageRoot '安装记录'
        Move-AnimationResidual $InstallRoot $Trash $PackageRoot
    }
    if((Test-Path -LiteralPath $InstallRoot) -and -not (Test-Path -LiteralPath $StatePath) -and -not (Test-Path -LiteralPath $JournalPath)) {
        # No published journal means no external link was changed by this preparation.
        $Trash=New-AnimationTrash $PackageRoot '未发布安装准备残余'
        Move-AnimationResidual $InstallRoot $Trash $PackageRoot
    }
    # Recovery can change original shortcuts; scan only after it completes.
    $Plan=Get-AnimationShortcutPlan -PackageRoot $PackageRoot -Target $Target -Locations $Locations -ShellFactory $ShellFactory -PropertyReader $PropertyReader
    New-AnimationDirectory $InstallRoot @($PackageRoot)
    $BackupRoot=Join-Path $InstallRoot 'backups'; $StageRoot=Join-Path $InstallRoot 'staged'
    New-AnimationDirectory $BackupRoot @($PackageRoot); New-AnimationDirectory $StageRoot @($PackageRoot)
    if (-not $ShellFactory) {$ShellFactory={New-Object -ComObject WScript.Shell}}
    $Shell=& $ShellFactory
    $State=[pscustomobject]@{version=1;id=[guid]::NewGuid().ToString('N');active=$false;packageRoot=$PackageRoot;target=$Target;locations=$Locations;installedAt=(Get-Date).ToString('o');entries=@();warnings=$Plan.warnings}
    $Entries=New-Object 'Collections.Generic.List[object]'
    $Number=0
    try {
    $IconModule=Join-Path $PSScriptRoot 'shortcut-icons.psm1'
    Assert-AnimationSafePath -Path $IconModule -AllowedRoots @($PackageRoot) | Out-Null
    Import-Module $IconModule -Force
    foreach ($Planned in @($Plan.entries)) {
        $Number++; $Backup=$null; $Stage=Join-Path $StageRoot ($Number.ToString('D4')+'.lnk')
        if ($Planned.kind -eq 'modified') {
            Assert-AnimationSafePath -Path $Planned.path -AllowedRoots @($Locations.Values) | Out-Null
            if ((Get-AnimationHash $Planned.path) -ne $Planned.originalHash) { throw ('入口在安装期间改变：' + $Planned.path) }
            $Backup=Join-Path $BackupRoot ($Number.ToString('D4')+'.lnk')
            Assert-AnimationSafePath -Path $Backup -AllowedRoots @($PackageRoot) -AllowMissing | Out-Null
            [IO.File]::Copy($Planned.path,$Backup,$false)
            if ((Get-AnimationHash $Backup) -ne $Planned.originalHash) { throw '原快捷方式备份校验失败。' }
        }
        Assert-AnimationSafePath -Path $Stage -AllowedRoots @($PackageRoot) -AllowMissing | Out-Null
        $Link=$Shell.CreateShortcut($Stage)
        $Link.TargetPath=Assert-AnimationSafePath -Path (Join-Path $PackageRoot 'extension\startup-host.exe') -AllowedRoots @($PackageRoot)
        $Link.Arguments='--installed-entry --native-cover'
        $PersistentIcon=Get-AnimationPersistentIcon -PackageRoot $PackageRoot -SourceTarget $Planned.sourceTarget -IconLocation $Planned.icon -Number $Number
        $Link.WorkingDirectory=$PackageRoot; $Link.WindowStyle=7; $Link.Description=$Planned.description; $Link.Hotkey=$Planned.hotkey; $Link.IconLocation=$PersistentIcon
        $Link.Save()
        Assert-AnimationSafePath -Path $Stage -AllowedRoots @($PackageRoot) | Out-Null
        $Temp=Join-Path (Split-Path -Parent $Planned.path) ('.codex-animation-'+$State.id+'-'+$Number.ToString('D4')+'.tmp')
        $RestoreTemp=Join-Path (Split-Path -Parent $Planned.path) ('.codex-animation-'+$State.id+'-'+$Number.ToString('D4')+'-restore.tmp')
        $Entries.Add([pscustomobject]@{path=$Planned.path;kind=$Planned.kind;location=$Planned.location;originalHash=$Planned.originalHash;backup=$Backup;installedHash=(Get-AnimationHash $Stage);stage=$Stage;temp=$Temp;restoreTemp=$RestoreTemp;status='pending'})
    }
    $State.entries=@($Entries.ToArray())
    Write-AnimationJson $JournalPath $State $PackageRoot
    } catch {
        $Failure=$_.Exception.Message
        $Trash=New-AnimationTrash $PackageRoot '安装准备失败'
        Move-AnimationResidual $InstallRoot $Trash $PackageRoot
        throw ('安装准备失败，尚未修改任何入口：'+$Failure)
    }
    try {
        foreach ($Entry in @($State.entries)) {
            Assert-AnimationSafePath -Path $Entry.path -AllowedRoots @($Locations.Values) -AllowMissing | Out-Null
            New-AnimationDirectory (Split-Path -Parent $Entry.path) @($Locations.Values)
            Assert-AnimationSafePath -Path $Entry.stage -AllowedRoots @($PackageRoot) | Out-Null
            if((Get-AnimationHash $Entry.stage) -ne $Entry.installedHash){throw ('待写入快捷方式在安装期间发生变化：'+$Entry.stage)}
            if ($Entry.kind -eq 'modified') {
                if ((Get-AnimationHash $Entry.path) -ne $Entry.originalHash) { throw ('入口在安装期间改变：' + $Entry.path) }
                Write-AnimationAtomicFile -Path $Entry.path -Bytes ([IO.File]::ReadAllBytes($Entry.stage)) -AllowedRoots @($Locations.Values) -PackageRoot $PackageRoot -ExpectedHash $Entry.originalHash -TempPath $Entry.temp
            } else {Write-AnimationAtomicFile -Path $Entry.path -Bytes ([IO.File]::ReadAllBytes($Entry.stage)) -AllowedRoots @($Locations.Values) -PackageRoot $PackageRoot -TempPath $Entry.temp}
            if ((Get-AnimationHash $Entry.path) -ne $Entry.installedHash) { throw ('新快捷方式校验失败：' + $Entry.path) }
            $Entry.status='installed'
        }
        $State.active=$true
        Write-AnimationJson $StatePath $State $PackageRoot
    } catch {
        $Failure=$_.Exception.Message; $Trash=New-AnimationTrash $PackageRoot '安装失败恢复'
        $Conflicts=@(Restore-AnimationEntries $State $PackageRoot $Locations $Trash)
        $State.active=$false
        Write-AnimationJson $StatePath $State $PackageRoot
        throw ('安装失败，已尝试恢复原入口：' + $Failure + $(if ($Conflicts.Count) {'；未恢复：'+($Conflicts -join '；')}))
    }
    $Trash=New-AnimationTrash $PackageRoot '安装临时文件'
    Move-AnimationResidual $JournalPath $Trash $PackageRoot
    Move-AnimationResidual $StageRoot $Trash $PackageRoot
    return [pscustomobject]@{installed=$true;alreadyInstalled=$false;state=$State;conflicts=@();warnings=$Plan.warnings}
}

function Invoke-AnimationShortcutUninstallCore {
    param([Parameter(Mandatory=$true)][string]$PackageRoot, [hashtable]$Locations, [switch]$CheckOnly)
    $PackageRoot=Assert-AnimationSafePath -Path $PackageRoot
    if (-not $Locations) {$Locations=Get-AnimationLocations}
    $InstallRoot=Join-Path $PackageRoot 'Windows\installation'; $StatePath=Join-Path $InstallRoot 'state.json'; $JournalPath=Join-Path $InstallRoot 'pending.json'
    Assert-AnimationSafePath -Path $StatePath -AllowedRoots @($PackageRoot) -AllowMissing | Out-Null
    Assert-AnimationSafePath -Path $JournalPath -AllowedRoots @($PackageRoot) -AllowMissing | Out-Null
    $ReadPath=if(Test-Path -LiteralPath $StatePath){$StatePath}elseif(Test-Path -LiteralPath $JournalPath){$JournalPath}else{$null}
    if (-not $ReadPath) {return [pscustomobject]@{uninstalled=$true;alreadyUninstalled=$true;conflicts=@()}}
    $State=Get-Content -LiteralPath $ReadPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-AnimationState $State $PackageRoot $Locations
    if ($CheckOnly) {return [pscustomobject]@{checkOnly=$true;uninstalled=$false;state=$State}}
    $Trash=New-AnimationTrash $PackageRoot '删除动画恢复入口'
    # Disable the wrapper before restoring links; never stop an existing ChatGPT process.
    $State.active=$false
    Write-AnimationJson $StatePath $State $PackageRoot
    $Conflicts=@(Restore-AnimationEntries $State $PackageRoot $Locations $Trash)
    Write-AnimationJson $StatePath $State $PackageRoot
    if (-not $Conflicts.Count) {Move-AnimationResidual $InstallRoot $Trash $PackageRoot}
    return [pscustomobject]@{uninstalled=($Conflicts.Count -eq 0);alreadyUninstalled=$false;conflicts=$Conflicts;trash=$Trash;state=$State}
}

function Invoke-AnimationInstallationLock([string]$PackageRoot,[scriptblock]$Operation) {
    # Also guard callers that import this module directly. In normal BAT
    # usage .NET's named mutex is re-entrant on this same PowerShell thread.
    $Lifecycle=Enter-AnimationLifecycle $PackageRoot
    try {
        $PackageRoot=Assert-AnimationSafePath -Path $Lifecycle.Root
        $Sha=[Security.Cryptography.SHA256]::Create()
        try{$Name='Local\ZL-Prelude-Windows-'+([BitConverter]::ToString($Sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($PackageRoot.ToLowerInvariant())))).Replace('-','')}finally{$Sha.Dispose()}
        $Mutex=New-Object Threading.Mutex($false,$Name);$Held=$false
        try{try{$Held=$Mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$Held=$true};if(-not $Held){throw '安装或卸载已在运行，请等待它完成后重试。'};& $Operation}
        finally{if($Held){$Mutex.ReleaseMutex()};$Mutex.Dispose()}
    } finally {Exit-AnimationLifecycle $Lifecycle}
}

function Invoke-AnimationShortcutInstall {
    param([Parameter(Mandatory=$true)][string]$PackageRoot,[Parameter(Mandatory=$true)]$Target,[hashtable]$Locations,[switch]$CheckOnly,[scriptblock]$ShellFactory,[scriptblock]$PropertyReader)
    $Arguments=@{}+ $PSBoundParameters
    Invoke-AnimationInstallationLock $PackageRoot {Invoke-AnimationShortcutInstallCore @Arguments}
}

function Get-AnimationProcessArguments([string]$Line) {
    if (-not ('AnimationUninstall.Arguments' -as [type])) {
        Add-Type -Namespace AnimationUninstall -Name Arguments -MemberDefinition @'
[DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
static extern IntPtr CommandLineToArgvW(string command, out int count);
[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
public static string[] Parse(string command) {
    int count;
    IntPtr memory = CommandLineToArgvW(command, out count);
    if (memory == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    try {
        var result = new string[count];
        for (int i = 0; i < count; i++)
            result[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(memory, i * IntPtr.Size));
        return result;
    } finally { LocalFree(memory); }
}
'@
    }
    [AnimationUninstall.Arguments]::Parse($Line)
}

function Get-AnimationPackageProcesses([string]$PackageRoot, [int]$ParentId, [hashtable]$PreviousParents = @{}) {
    $HostPath = Join-Path $PackageRoot 'extension\startup-host.exe'
    $Scripts = @('extension\installed-session.mjs','extension\run-windows.mjs') | ForEach-Object {Join-Path $PackageRoot $_}
    $Profile = Join-Path $PackageRoot 'Windows\settings-browser-profile'
    $BrowserNames = @('msedge.exe','chrome.exe','msedge_crashpad_handler.exe','chrome_crashpad_handler.exe','crashpad_handler.exe')
    $Names = @('startup-host.exe','node.exe','powershell.exe','cmd.exe','reg.exe') + $BrowserNames
    $Filter = ($Names | ForEach-Object {"Name='$_'"}) -join ' OR '
    $Session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $Rows = @(Get-CimInstance Win32_Process -Filter "SessionId=$Session AND ($Filter)" -Property Name,ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine)
    $Owned = @{}
    foreach ($Row in $Rows) {
        if ($Row.ProcessId -eq $PID -or $Row.ProcessId -eq $ParentId) {continue}
        $Role = $null
        if ($Row.Name -eq 'startup-host.exe' -and $Row.ExecutablePath -eq $HostPath) {
            $Role = 'host'
        } elseif ($Row.CommandLine -and $Row.CommandLine.IndexOf($PackageRoot+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $Argv = @(Get-AnimationProcessArguments $Row.CommandLine)
            if ($Row.Name -eq 'node.exe' -and $Argv.Count -ge 2 -and $Scripts -contains $Argv[1]) {
                $Role = 'node'
            } elseif ($Row.Name -eq 'powershell.exe' -and $Argv.Count -ge 6 -and $Argv[1] -eq '-NoProfile' -and
                $Argv[2] -eq '-ExecutionPolicy' -and $Argv[3] -eq 'Bypass' -and $Argv[4] -eq '-File' -and $Argv[5] -eq (Join-Path $PackageRoot 'tools\show-error.ps1')) {
                $Role = 'dialog'
            } elseif ($BrowserNames -contains $Row.Name) {
                # Any browser directory switch inside the private settings profile. Besides the
                # profile itself this covers the Edge instance that Edge relaunches in the
                # background when the settings window closes (startup boost): it inherits the
                # redirected LOCALAPPDATA, so its data, crash and metrics folders lie under
                # settings-browser-profile\local-appdata and keep the package folder in use.
                $InProfile = @($Argv | Where-Object {
                    $_ -match '^--(?:user-data-dir|database|crash-dumps-dir|metrics-dir)=(?<dir>.+)$' -and
                    ($Matches.dir.TrimEnd('\') -eq $Profile -or $Matches.dir.StartsWith($Profile + '\', [StringComparison]::OrdinalIgnoreCase))
                }).Count -gt 0
                if ($InProfile) {
                    $Role = if (($Argv -like '--type=*') -or $Row.Name -like '*crashpad*') {'browser-child'} else {'browser'}
                }
            } elseif ($Row.Name -eq 'cmd.exe' -and $Row.CommandLine -match '^\s*(?:"[^"]+"|[^\s"]+)\s+(?:/[ds]\s+)*/c\s+"?"?(?<bat>[^"]+?\.bat)"?\s*"?\s*$') {
                # A standalone batch window can be sitting at "pause" with the
                # package as its working directory. Never close an interactive shell.
                $Batch = $Matches.bat
                if (@('启动动画.bat','删除动画.bat','修改图片配置.bat','预览动画.bat') |
                    Where-Object {(Join-Path $PackageRoot $_) -eq $Batch}) {$Role = 'batch'}
            }
        }
        if ($Role) {$Owned[[int]$Row.ProcessId] = [pscustomobject]@{Row=$Row;Role=$Role}}
    }
    # Chromium helpers can omit the profile switch. Only inherit ownership along a
    # verified browser branch with the same browser executable and no profile of its own:
    # a helper (explicit child type), or a browser the settings browser relaunched in the
    # background, which then runs on the package's redirected LOCALAPPDATA profile.
    do {
        $Added = $false
        foreach ($Row in $Rows) {
            $Id = [int]$Row.ProcessId
            $Parent = $Owned[[int]$Row.ParentProcessId]
            if (-not $Parent) {
                # A child can start between the snapshot and its parent's exit. Only
                # accept children born during the lifetime of the verified parent.
                $Parent = $PreviousParents[[int]$Row.ParentProcessId]
                if (-not $Parent -or $Row.CreationDate -gt $Parent.Until) {continue}
            }
            if ($Owned.ContainsKey($Id) -or $Row.CreationDate -lt $Parent.Row.CreationDate) {continue}
            if ($Parent.Role -in @('browser','browser-child') -and $Row.ExecutablePath -and
                $Row.ExecutablePath -eq $Parent.Row.ExecutablePath -and $Row.CommandLine) {
                $Argv = @(Get-AnimationProcessArguments $Row.CommandLine)
                if (-not ($Argv -like '--user-data-dir=*')) {
                    $Role = if ($Argv -like '--type=*') {'browser-child'} else {'browser'}
                    $Owned[$Id] = [pscustomobject]@{Row=$Row;Role=$Role}; $Added = $true
                }
            } elseif ($Parent.Role -eq 'host' -and $Row.Name -eq 'node.exe' -and $Row.CommandLine -and
                (@(Get-AnimationProcessArguments $Row.CommandLine)[1] -eq '-p')) {
                $Owned[$Id] = [pscustomobject]@{Row=$Row;Role='node'}; $Added = $true
            } elseif ($Parent.Role -eq 'node' -and $Row.Name -eq 'reg.exe' -and $Row.CommandLine) {
                $Argv = @(Get-AnimationProcessArguments $Row.CommandLine)
                if ($Argv.Count -eq 5 -and $Argv[1] -eq 'query' -and $Argv[2] -match '^HK(CU|LM)\\SOFTWARE\\(WOW6432Node\\)?Valve\\Steam$' -and
                    $Argv[3] -eq '/v' -and $Argv[4] -in @('SteamPath','InstallPath')) {
                    $Owned[$Id] = [pscustomobject]@{Row=$Row;Role='query'}; $Added = $true
                }
            }
        }
        # The other way round: a background browser left from an earlier settings window
        # has outlived the browser that started it, and its own command line names no
        # folder. Its helpers (crash handler, GPU, renderers) name the package profile, and
        # only the browser running that profile starts them, so their parent is ours too.
        foreach ($Child in @($Owned.Values | Where-Object {$_.Role -eq 'browser-child'})) {
            $ParentRow = $Rows | Where-Object {[int]$_.ProcessId -eq [int]$Child.Row.ParentProcessId} | Select-Object -First 1
            if (-not $ParentRow -or $Owned.ContainsKey([int]$ParentRow.ProcessId) -or
                [int]$ParentRow.ProcessId -eq $PID -or [int]$ParentRow.ProcessId -eq $ParentId -or
                -not $ParentRow.ExecutablePath -or $ParentRow.ExecutablePath -ne $Child.Row.ExecutablePath -or
                -not $ParentRow.CommandLine -or $ParentRow.CreationDate -gt $Child.Row.CreationDate) {continue}
            $Argv = @(Get-AnimationProcessArguments $ParentRow.CommandLine)
            if ($Argv -like '--type=*') {continue}
            $Dirs = @($Argv | Where-Object {$_ -like '--user-data-dir=*'} | ForEach-Object {$_.Substring(16).TrimEnd('\')})
            if ($Dirs | Where-Object {$_ -ne $Profile -and -not $_.StartsWith($Profile + '\', [StringComparison]::OrdinalIgnoreCase)}) {continue}
            $Owned[[int]$ParentRow.ProcessId] = [pscustomobject]@{Row=$ParentRow;Role='browser'}; $Added = $true
        }
    } while ($Added)
    $Owned.Values
}

function Stop-AnimationPackageProcesses([string]$PackageRoot) {
    $PackageRoot = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\')
    $ParentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -Property ParentProcessId).ParentProcessId
    $Timer = [Diagnostics.Stopwatch]::StartNew()
    $Stopped = @{}
    $PreviousParents = @{}
    $Empty = 0
    do {
        $Found = @(Get-AnimationPackageProcesses $PackageRoot $ParentId $PreviousParents)
        if ($Found.Count -eq 0) {
            if (++$Empty -ge 2) {return $Stopped.Count}
        } else {
            $Empty = 0
            $Held = @()
            $Problems = @()
            try {
                foreach ($Item in $Found) {
                    $Row = $Item.Row
                    $Process = $null
                    try {
                        $Process = [Diagnostics.Process]::GetProcessById($Row.ProcessId)
                        $null = $Process.Handle
                        # CIM truncates process creation time to microseconds. Pin the
                        # process object and match its birth time before signalling it.
                        $Born = $Process.StartTime.ToFileTimeUtc()
                        if ($Born - ($Born % 10) -ne $Row.CreationDate.ToFileTimeUtc()) {continue}
                        $Held += [pscustomobject]@{Process=$Process;Role=$Item.Role;Row=$Row}
                        $Process = $null
                    } catch {
                        if (Get-Process -Id $Row.ProcessId -ErrorAction SilentlyContinue) {$Problems += "$($Row.Name) (PID $($Row.ProcessId)): $($_.Exception.Message)"}
                    } finally {if ($Process) {$Process.Dispose()}}
                }
                foreach ($Item in $Held) {
                    if ($Item.Role -ne 'browser') {continue}
                    try {
                        if (-not $Item.Process.HasExited -and $Item.Process.CloseMainWindow()) {$null = $Item.Process.WaitForExit(1500)}
                    } catch [InvalidOperationException] { } # Browser exited between the two calls.
                }
                # Stop the host before its runner so it cannot start another helper or
                # interpret the runner's exit as a launch error. ChatGPT has its own lifetime.
                foreach ($Item in ($Held | Sort-Object {if ($_.Role -eq 'host') {0} else {1}})) {
                    $Process = $Item.Process
                    try {
                        if (-not $Process.HasExited) {$Process.Kill()}
                        $Stopped[$Process.Id] = $true
                    } catch {
                        if (-not $Process.HasExited) {$Problems += "$($Process.ProcessName) (PID $($Process.Id)): $($_.Exception.Message)"}
                    }
                }
            } finally {
                foreach ($Item in $Held) {
                    try {
                        if ($Item.Role -in @('host','node','browser','browser-child')) {
                            $Until = if ($Item.Process.HasExited) {$Item.Process.ExitTime} else {Get-Date}
                            $PreviousParents[$Item.Process.Id] = [pscustomobject]@{Row=$Item.Row;Role=$Item.Role;Until=$Until}
                        }
                    } finally {$Item.Process.Dispose()}
                }
            }
            if ($Problems.Count) {throw ('未能结束以下动画进程，请处理后重试：' + ($Problems -join '；'))}
        }
        Start-Sleep -Milliseconds 150
    } while ($Timer.ElapsedMilliseconds -lt 10000)
    $Remaining = @(Get-AnimationPackageProcesses $PackageRoot $ParentId $PreviousParents | ForEach-Object {"$($_.Row.Name) (PID $($_.Row.ProcessId))"})
    if ($Remaining.Count) {throw ('动画进程仍占用此安装，请重试：' + ($Remaining -join '；'))}
    return $Stopped.Count
}

function Invoke-AnimationShortcutUninstall {
    param([Parameter(Mandatory=$true)][string]$PackageRoot,[hashtable]$Locations,[switch]$CheckOnly)
    $Arguments=@{}+ $PSBoundParameters
    Invoke-AnimationInstallationLock $PackageRoot {
        try {$Result = Invoke-AnimationShortcutUninstallCore @Arguments}
        finally {if (-not $CheckOnly) {$Stopped = Stop-AnimationPackageProcesses $PackageRoot}}
        if (-not $CheckOnly) {$Result | Add-Member -NotePropertyName stoppedProcesses -NotePropertyValue $Stopped}
        $Result
    }
}

Export-ModuleMember -Function Assert-AnimationSafePath,Get-AnimationLocations,Get-AnimationVerifiedTarget,Get-AnimationShortcutPlan,Invoke-AnimationShortcutInstall,Invoke-AnimationShortcutUninstall
