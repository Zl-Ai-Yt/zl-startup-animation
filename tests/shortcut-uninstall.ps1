# Helper of shortcut-installation.test.mjs: runs the package's uninstall against a throw-away
# package folder and a throw-away "desktop" under <Output> (the real desktop and a real
# installation are never touched) and prints one JSON line per case.
#   created-rewritten   a shortcut the installer created, later saved again by Windows
#   created-repointed   a created shortcut that somebody pointed at another program
#   replaced-rewritten  a shortcut the installer had replaced (backup kept), later saved again
#   created-removed     a created shortcut the user deleted by hand
param([Parameter(Mandatory=$true)][string]$Package, [Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Import-Module (Join-Path $Package 'tools\shortcut-installation.psm1') -Force
$Shell = New-Object -ComObject WScript.Shell
$Other = Join-Path (Join-Path $env:SystemRoot 'System32') 'notepad.exe'
function Invoke-Case([string]$Name, [string]$Kind, [string]$Later) {
    # A folder of its own for every run: the uninstall moves its records away, so a folder
    # cannot be used twice.
    $Root = Join-Path $Output ($Name + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    $Pkg = Join-Path $Root 'pkg'; $Desk = Join-Path $Root 'desk'; $Elsewhere = Join-Path $Root 'other'
    foreach ($Dir in @((Join-Path $Pkg 'extension'), (Join-Path $Pkg 'Windows\installation\backups'), $Desk, $Elsewhere)) { [IO.Directory]::CreateDirectory($Dir) | Out-Null }
    $Launcher = Join-Path $Pkg 'extension\startup-host.exe'
    Copy-Item -LiteralPath (Join-Path $Package 'extension\startup-host.exe') -Destination $Launcher
    $Path = Join-Path $Desk 'ChatGPT.lnk'
    $Entry = [ordered]@{ path = $Path; kind = $Kind; location = 'Desktop'; originalHash = $null; backup = $null }
    if ($Kind -eq 'modified') {
        $Original = $Shell.CreateShortcut($Path); $Original.TargetPath = $Other; $Original.Save()
        $Backup = Join-Path $Pkg 'Windows\installation\backups\0001.lnk'
        Copy-Item -LiteralPath $Path -Destination $Backup
        $Entry.originalHash = (Get-FileHash -LiteralPath $Backup -Algorithm SHA256).Hash; $Entry.backup = $Backup
    }
    $Link = $Shell.CreateShortcut($Path); $Link.TargetPath = $Launcher; $Link.Arguments = '--installed-entry --native-cover'; $Link.WorkingDirectory = $Pkg; $Link.WindowStyle = 7; $Link.Description = 'as installed'; $Link.Save()
    $Entry.installedHash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if ($Later -eq 'removed') { [IO.File]::Move($Path,(Join-Path $Root 'removed-by-fixture.lnk')) }
    else {
        $Again = $Shell.CreateShortcut($Path)
        if ($Later -eq 'repointed') { $Again.TargetPath = $Other; $Again.Arguments = '' }
        $Again.Description = 'saved again'; $Again.Save()
    }
    $Changed = (Test-Path -LiteralPath $Path) -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Entry.installedHash
    $Id = [guid]::NewGuid().ToString('N')
    $Entry.stage = Join-Path $Pkg 'Windows\installation\staged\0001.lnk'
    $Entry.temp = Join-Path $Desk ('.codex-animation-' + $Id + '-0001.tmp'); $Entry.restoreTemp = Join-Path $Desk ('.codex-animation-' + $Id + '-0001-restore.tmp'); $Entry.status = 'installed'
    $State = [ordered]@{ version = 1; id = $Id; active = $true; packageRoot = $Pkg; target = @{ mode = 'installed'; appId = 'Test!App'; executable = 'C:\none.exe' }; installedAt = (Get-Date).ToString('o'); entries = @($Entry); warnings = @() }
    [IO.File]::WriteAllText((Join-Path $Pkg 'Windows\installation\state.json'), ($State | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($true)))
    $Locations = @{ Desktop = $Desk; CommonDesktop = $Elsewhere; Programs = $Elsewhere; Taskbar = $Elsewhere }
    $Result = Invoke-AnimationShortcutUninstall -PackageRoot $Pkg -Locations $Locations
    $Starts = if (Test-Path -LiteralPath $Path) { Split-Path -Leaf ($Shell.CreateShortcut($Path)).TargetPath } else { $null }
    [ordered]@{ name = $Name; bytesChanged = [bool]$Changed; uninstalled = [bool]$Result.uninstalled; conflicts = @($Result.conflicts).Count; starts = $Starts
        record = (Test-Path -LiteralPath (Join-Path $Pkg 'Windows\installation\state.json')) } | ConvertTo-Json -Compress
}
Invoke-Case 'created-rewritten' 'created' 'rewritten'
Invoke-Case 'created-repointed' 'created' 'repointed'
Invoke-Case 'replaced-rewritten' 'modified' 'rewritten'
Invoke-Case 'created-removed' 'created' 'removed'
