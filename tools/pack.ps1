param([string]$OutputDirectory = '')
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if (!$OutputDirectory) { $OutputDirectory = Join-Path $root 'Windows\release' }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Ship only runtime files and documentation. Keep both packaging scripts in the source tree.
$files = @'
README.md
README.en.md
brand/zl-prelude.png
LICENSE
THIRD_PARTY_NOTICES.md
THIRD_PARTY_NOTICES.en.md
licenses/MinGW-w64-runtime.txt
licenses/winpthreads.txt
licenses/zlib.txt
licenses/GCC-Runtime-Exception-3.1.txt
licenses/GPL-3.0.txt
licenses/LGPL-2.1.txt
licenses/Feather.txt
animation-worker.js
animation/01-setup.js
animation/02-motion.js
animation/03-layout.js
animation/04-contours.js
animation/05-closing.js
animation/06-hud.js
animation/07-render.js
animation/08-transport.js
animation/09-startup.js
contour-geometry.js
extension/app-profile.json
extension/app-profile.mjs
extension/attach.mjs
extension/cdp.mjs
extension/compat-report.mjs
extension/early-skin.mjs
extension/installed-session.mjs
extension/integrity.mjs
extension/image-effects-import.mjs
extension/image-effects-manifest.mjs
extension/library-runtime.mjs
extension/media-library.mjs
extension/media-library/common.mjs
extension/media-library/core.mjs
extension/media-library/import.mjs
extension/media-library/items.mjs
extension/media-library/selection.mjs
extension/media-library/state.mjs
extension/native-cover.mjs
extension/native-package.mjs
extension/native-pointer.mjs
extension/native-storage.mjs
extension/native-stream.mjs
extension/native-wallpaper.mjs
extension/native-wallpaper/capture.exe
extension/native-window-preview.mjs
extension/payload.mjs
extension/pkg-index.mjs
extension/renderer.mjs
extension/run-windows.mjs
extension/scene-assets.mjs
extension/scene-compat-package.mjs
extension/scene-engine-assets.mjs
extension/scene-input.js
extension/scene-interactions.mjs
extension/scene-package.mjs
extension/scene-properties.mjs
extension/scene-resource-bridge.mjs
extension/scene-thumbnail.mjs
extension/scene-zip.mjs
extension/script-parts.mjs
extension/settings-file.mjs
extension/startup-curtain.mjs
extension/startup-gate.mjs
extension/startup-host.exe
extension/wallpaper-engine.mjs
extension/wallpaper.css
extension/workshop.mjs
image-settings.js
index.template.html
media-playback.js
native-scene-playback.js
playback-settings.js
scene-timing.js
shared/defaults.js
shared/limits.mjs
style.css
tools/compat-check.mjs
tools/contour-worker.js
tools/editor-launch.mjs
tools/import/frame-decoder.js
tools/import/path-filter.js
tools/import/poster.js
tools/import/vectorize.js
tools/install-animation.ps1
tools/library-settings.css
tools/library-settings.html
tools/library-settings/01-state.js
tools/library-settings/02-library-view.js
tools/library-settings/03-import.js
tools/library-settings/04-controls.js
tools/library-settings/05-workshop.js
tools/library-settings/06-sync.js
tools/library-settings/07-scene-options.js
tools/library-settings/08-interactions.js
tools/library-settings/09-options-window.js
tools/library-settings/10-page.js
tools/scene-compat-loader.js
tools/scene-preview.html
tools/scene-preview.js
tools/server/errors.mjs
tools/server/native-views.mjs
tools/server/preview-client.mjs
tools/server/scene-jobs.mjs
tools/settings-server.mjs
tools/setup-artwork.mjs
tools/setup-brand.mjs
tools/setup-local.mjs
tools/setup-local.ps1
tools/setup-verify.ps1
tools/shortcut-icons.psm1
tools/shortcut-installation.psm1
tools/show-error.ps1
tools/skin-coverage.mjs
修改图片配置.bat
兼容性自检.bat
删除动画.bat
启动动画.bat
安装.bat
预览动画.bat
'@ -split '\r?\n'
function Assert-PlainPath([string]$Path) {
    while ($Path) {
        if (Test-Path -LiteralPath $Path) {
            $info=Get-Item -LiteralPath $Path -Force
            if ($info.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw "检测到链接 $Path"}
        }
        $Path=Split-Path -Parent $Path
    }
}
function Get-ZipDigest($stream) {
    $hash=[Security.Cryptography.SHA256]::Create()
    try {return [BitConverter]::ToString($hash.ComputeHash($stream))} finally {$stream.Dispose();$hash.Dispose()}
}
if ($files -notcontains 'index.template.html' -or ($files -match '^(?:index\.html$|assets/)|\.ico$')) {
    throw '发布包只能包含启动页面模板，不能包含本机启动页面和图标。'
}
# Include the full notices for offline installations.
$requiredNotices = @('LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.en.md')
foreach ($name in $requiredNotices) {
    if ($files -cnotcontains $name) {throw "发布清单缺少许可文件 $name"}
}
$hashes=@{}
foreach ($name in $files) {
    if (!$name -or $name.Length -gt 120 -or $name -match '(^|/)(?:[.]|Windows(?:/|$)|待删除|备份|memory|node_modules)|[:\\]|[. ]$|\.(?:zip|pkg|zl-prelude-windows-scene|dxs|dll|log|tmp|pending|lock)$' -or $hashes.ContainsKey($name)) {
        throw "发布目录中存在非法或重复路径 $name"
    }
    $source=Join-Path $root $name
    Assert-PlainPath $source
    if (!(Test-Path -LiteralPath $source -PathType Leaf)) {throw "缺少文件 $name"}
    $hashes[$name]=Get-ZipDigest ([IO.File]::OpenRead($source))
    if ($name -cin $requiredNotices -or $name -like 'licenses/*') {
        $noticeText=[IO.File]::ReadAllText($source)
        if ([string]::IsNullOrWhiteSpace($noticeText)) {throw "许可文件为空 $name"}
        if ($name -clike 'THIRD_PARTY_NOTICES*.md') {
            $links=[regex]::Matches($noticeText, '\]\((licenses/[A-Za-z0-9_.-]+\.txt)\)')
            if (!$links.Count) {throw '第三方声明未列出许可原文。'}
            foreach ($link in $links) {
                $expected=$link.Groups[1].Value
                if ($files -cnotcontains $expected) {throw "发布清单缺少许可文件 $expected"}
            }
        }
    }
    if ($name -eq 'index.template.html') {
        $html=[IO.File]::ReadAllText($source)
        if ([regex]::Matches($html,'__LOCAL_STARTUP_MARK__').Count -ne 1 -or
            [regex]::Matches($html,'(?i)<path\b').Count -ne 1 -or
            $html -cnotmatch '<path fill="#ffffff" d="__LOCAL_STARTUP_MARK__"/>') {
            throw '启动模板必须保留唯一的空标志占位符，请勿用本机生成的页面打包。'
        }
    }
}
Assert-PlainPath $OutputDirectory
[void][IO.Directory]::CreateDirectory($OutputDirectory)
Assert-PlainPath $OutputDirectory
$target=Join-Path $OutputDirectory 'ZL-Prelude-Windows.zip'
if(Test-Path -LiteralPath $target){$target=Join-Path $OutputDirectory ('ZL-Prelude-Windows-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'.zip')}
$partial=$target+'.pending'
if(Test-Path -LiteralPath $partial){throw '已存在未完成的压缩包。请检查输出目录。'}
$zip=[IO.Compression.ZipFile]::Open($partial,[IO.Compression.ZipArchiveMode]::Create,[Text.Encoding]::UTF8)
try {
    [void]$zip.CreateEntry('Windows/runtime-temp/')
    foreach ($file in $files) {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $root $file),$file,[IO.Compression.CompressionLevel]::Optimal)
    }
} finally {$zip.Dispose()}
$zip=[IO.Compression.ZipFile]::OpenRead($partial)
try {
    if ($zip.Entries.Count -ne $files.Count + 1) {throw '压缩包文件数量不符。'}
    foreach($item in $zip.Entries){
        $name=$item.FullName
        if($name -ceq 'Windows/runtime-temp/' -and !$item.Length){continue}
        if(!$hashes.ContainsKey($name) -or (Get-ZipDigest ($item.Open())) -ne $hashes[$name]) {throw "压缩包内容不符 $name"}
        $hashes.Remove($name)
    }
    if ($hashes.Count) {throw '压缩包缺少文件。'}
} finally {$zip.Dispose()}
[IO.File]::Move($partial,$target)
Write-Host "已生成 $target"
Write-Host "已校验 $($files.Count) 个文件，含项目许可和第三方声明。压缩包不含本机图标、启动标志、Wallpaper Engine、壁纸、安装记录及运行数据。"
