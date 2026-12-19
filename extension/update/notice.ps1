[CmdletBinding()]
param (
    [Parameter(Mandatory = $true)]
    [ValidatePattern('\A(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}\z')]
    [string]$ReleaseVersion,
    [Parameter(Mandatory = $true)]
    [ValidateSet('normal', 'important', 'mandatory')]
    [string]$Level
)
# One system balloon. Never execute text, open a remote URL or change user policy.
$ErrorActionPreference = 'Stop'
$notification = $null
$timer = $null
try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { exit 1 }
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $launcher = [IO.Path]::Combine([IO.Directory]::GetParent($PSScriptRoot).FullName, 'startup-host.exe')
    $notification = New-Object System.Windows.Forms.NotifyIcon
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 12000
    $timer.add_Tick({ [Windows.Forms.Application]::ExitThread() })
    $notification.Icon = [Drawing.SystemIcons]::Information
    $notification.Text = 'ZL-Prelude'
    $notification.BalloonTipTitle = if ($Level -eq 'normal') { 'ZL-Prelude 有新版本' } else { 'ZL-Prelude 重要更新' }
    $notification.BalloonTipText = "发现 v$ReleaseVersion。点击打开设置，查看更新说明。"
    $notification.BalloonTipIcon = [Windows.Forms.ToolTipIcon]::Info
    $notification.add_BalloonTipClicked({
        try {
            # Recheck the fixed local launcher path when the user clicks.
            $current = [IO.FileInfo]::new($launcher)
            if (!$current.Exists) { return }
            while ($current) {
                if ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
                if ($current -is [IO.FileInfo]) { $current = $current.Directory }
                else { $current = $current.Parent }
            }
            $start = [Diagnostics.ProcessStartInfo]::new($launcher, '--settings')
            $start.UseShellExecute = $false
            $start.WorkingDirectory = [IO.Directory]::GetParent([IO.Path]::GetDirectoryName($launcher)).FullName
            $editor = [Diagnostics.Process]::Start($start)
            if ($editor) { $editor.Dispose() }
        } catch {} finally { [Windows.Forms.Application]::ExitThread() }
    })
    $notification.Visible = $true
    $timer.Start()
    $notification.ShowBalloonTip(10000)
    [Windows.Forms.Application]::Run()
} catch { exit 1 }
finally {
    if ($timer) { $timer.Stop(); $timer.Dispose() }
    if ($notification) { $notification.Visible = $false; $notification.Dispose() }
}
