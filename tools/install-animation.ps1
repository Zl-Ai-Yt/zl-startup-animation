param([ValidateSet('install','uninstall')][string]$Action='install', [switch]$CheckOnly)
$ErrorActionPreference='Stop'
$Lifecycle=$null
$env:PSModuleAnalysisCachePath='NUL'
# Started from a PowerShell 7 session (e.g. a .bat run in its terminal), Windows PowerShell
# inherits 7's module path and cannot load Get-FileHash. Built-in modules only.
$env:PSModulePath=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
try {
    # Take the interlock before any project writes, mutable reads or
    # shortcut/process work. This lease survives both nested uninstall calls.
    Import-Module (Join-Path $PSScriptRoot 'update-interlock.psm1') -Force
    $Lifecycle=Enter-AnimationLifecycle ([IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)))
    $PackageRoot=$Lifecycle.Root
    $RuntimePath=Join-Path $PackageRoot 'Windows\runtime-temp'
    foreach($Path in @($PackageRoot,$RuntimePath,(Join-Path $RuntimePath 'module-analysis.cache'))) {
        $Current=$Path
        while($Current){if(Test-Path -LiteralPath $Current){$Item=Get-Item -LiteralPath $Current -Force;if(($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw ('拒绝链接路径：'+$Current)};if(-not $Item.PSIsContainer){if(-not [PreludeLifecycle.DirectoryIdentity]::SingleLink($Current)){throw ('拒绝硬链接文件：'+$Current)}}};$Parent=Split-Path -Parent $Current;if($Parent -eq $Current){break};$Current=$Parent}
    }
    if(-not (Test-Path -LiteralPath $RuntimePath)){[IO.Directory]::CreateDirectory($RuntimePath)|Out-Null}
    $env:TEMP=$RuntimePath;$env:TMP=$RuntimePath;$env:PSModuleAnalysisCachePath=Join-Path $RuntimePath 'module-analysis.cache'
    Import-Module (Join-Path $PSScriptRoot 'shortcut-installation.psm1') -Force
    $PackageRoot=Assert-AnimationSafePath -Path $Lifecycle.Root
    if ($Action -eq 'uninstall') {
        $Result=Invoke-AnimationShortcutUninstall -PackageRoot $PackageRoot -CheckOnly:$CheckOnly
        if ($CheckOnly) {$Result | ConvertTo-Json -Depth 12;exit 0}
        if ($Result.conflicts.Count) {Write-Host '存在后来被修改或删除的入口，已保留原始备份：' -ForegroundColor Yellow; $Result.conflicts | ForEach-Object {Write-Host $_};exit 1}
        Write-Host ('动画已卸载，已确认本目录的动画程序全部退出。此次清理进程数为 ' + $Result.stoppedProcesses + '。') -ForegroundColor Green
        if ($Result.trash) {Write-Host ('卸载产生的文件已归集：'+$Result.trash)}
        exit 0
    }
    if (!$CheckOnly -and (!(Test-Path -LiteralPath (Join-Path $PackageRoot 'index.html') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $PackageRoot 'assets\chatgpt.ico') -PathType Leaf))) {
        throw '尚未准备启动页面和图标。请先运行「安装.bat」。'
    }
    # Windows-only build: the registered ChatGPT desktop app, verified as signed by OpenAI by
    # the native launcher itself (the same checks as every launch; it does not start the app).
    $Launcher=Join-Path $PackageRoot 'extension\startup-host.exe'
    Assert-AnimationSafePath -Path $Launcher -AllowedRoots @($PackageRoot) | Out-Null
    $Report=Join-Path $RuntimePath 'install-discovery.json'
    $Check=Start-Process -FilePath $Launcher -ArgumentList ('--check-only --report "'+$Report+'"') -Wait -PassThru -WindowStyle Hidden
    $Info=$null
    if(Test-Path -LiteralPath $Report){$Info=Get-Content -LiteralPath $Report -Raw -Encoding UTF8 | ConvertFrom-Json}
    if(-not $Info -or -not $Info.target){if($Info -and $Info.error){throw ([string]$Info.error)};throw '未找到 Windows 版 ChatGPT 桌面应用，请先安装。'}
    if($Check.ExitCode -ne 0){throw '无法验证 ChatGPT 的安装与签名。'}
    $Target=[pscustomobject]@{mode='installed';appId=$Info.target.appId;executable=$Info.target.executable}
    if(-not $CheckOnly){
        Write-Host 'ZL-Prelude-Windows v1.1.0  |  Zl-Ai-Yt  |  非官方工具，仅限个人非商业使用。'
        Write-Host '将备份并调整识别到的 ChatGPT 快捷方式。接入后将先运行 ZL-Prelude-Windows 启动器，图标和名称可能保持原样。'
        Write-Host '启动器会通过本机调试接口调整聊天页面的背景和样式。接口会保持到 ChatGPT 完全退出。共享电脑请注意本机访问权限。' -ForegroundColor Yellow
    }
    $Result=Invoke-AnimationShortcutInstall -PackageRoot $PackageRoot -Target $Target -CheckOnly:$CheckOnly
    if($CheckOnly){$Result | ConvertTo-Json -Depth 12;exit 0}
    if($Result.alreadyInstalled){Write-Host '已经安装，无需重复运行。' -ForegroundColor Green}else{Write-Host '一次安装完成，以后从以下入口启动即可播放动画（新建图标名为 ChatGPT）：' -ForegroundColor Green}
    $Result.state.entries | ForEach-Object {Write-Host ('  '+$_.path)}
    if($Result.conflicts.Count){Write-Host '以下入口安装后发生变化，未覆盖：' -ForegroundColor Yellow;$Result.conflicts | ForEach-Object {Write-Host $_}}
    $Result.warnings | ForEach-Object {Write-Host $_ -ForegroundColor Yellow}
    Write-Host ''
    Write-Host '覆盖的是上面列出的快捷方式。Windows 原生应用列表和部分已固定入口不会自动替换。'
    Write-Host '若想从任务栏启动，请取消原固定，再把上面列出的桌面快捷方式固定到任务栏。'
    Write-Host '动画文件夹安装后不能移动或直接删除；需要移动或停用时，先运行删除动画.bat。'
    Write-Host '安装没有启动 ChatGPT、修改其程序文件、设置开机自启或关闭任何程序。'
    exit 0
} catch {Write-Host $_.Exception.Message -ForegroundColor Red;exit 1}
finally {if($Lifecycle){Exit-AnimationLifecycle $Lifecycle}}
