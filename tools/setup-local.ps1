$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$root = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$win = Join-Path $root 'Windows'
$temp = Join-Path $win 'runtime-temp'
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
    Assert-LocalFolder $root
    foreach ($path in @($win,$temp)) {
        Assert-LocalFolder $path
        [void][IO.Directory]::CreateDirectory($path)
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
    [void][IO.Directory]::CreateDirectory($session)
    $report=Join-Path $session 'check.json'
    Write-Host 'ZL-Prelude-Windows v1.0.0  |  Zl-Ai-Yt  |  非官方工具，仅限个人非商业使用。'
    Write-Host '安装会从本机 ChatGPT 读取图标和启动标志，从本机 Wallpaper Engine 复制播放组件。'
    Write-Host '首次设置仅尝试导入当前主屏壁纸。此步骤不会更改快捷方式。'
    $hostFile=Join-Path $root 'extension\startup-host.exe'
    $probe=Start-Process -FilePath $hostFile -WorkingDirectory $root -ArgumentList ('--check-only --report "'+$report+'"') -WindowStyle Hidden -Wait -PassThru
    if ($probe.ExitCode -ne 0 -or !(Test-Path -LiteralPath $report -PathType Leaf)) {
        throw '启动器检查失败。请确认已安装 Windows 版 ChatGPT，并将完整压缩包解压到较短的本地路径。'
    }
    $node=(Get-Content -LiteralPath $report -Encoding UTF8 -Raw | ConvertFrom-Json).target.nodePath
    if (!$node -or !(Test-Path -LiteralPath $node -PathType Leaf)) {throw '找不到 ChatGPT 自带的 Node 运行环境。'}
    $script=Join-Path $PSScriptRoot 'setup-local.mjs'
    & $node $script $session
    $result=$LASTEXITCODE
    if ($result -eq 12 -and !$env:ZL_PRELUDE_WINDOWS_SETUP_NO_PAUSE) {
        $choice=Read-Host '输入含 wallpaper64.exe 的 Wallpaper Engine 安装目录，直接回车则跳过'
        if ($choice.Trim()) {
            $env:WALLPAPER_ENGINE_DIR=$choice.Trim().Trim('"')
            & $node $script $session
            $result=$LASTEXITCODE
        }
    }
    if ($result -eq 12) {
        Write-Host '未安装引擎。以后可重新运行本脚本。图片和视频可以通过「修改图片配置.bat」设置。'
    } elseif ($result -eq 0) {
        Write-Host '准备完成。可运行「预览动画.bat」。需要安装快捷方式时，请运行「启动动画.bat」。'
    }
    exit $result
} catch {
    Write-Host ('安装未完成。'+$_.Exception.Message) -ForegroundColor Red
    exit 1
} finally {
    if ($locked) {$mutex.ReleaseMutex()}
    if ($mutex) {$mutex.Dispose()}
}
