param([string]$OutputDirectory = '', [string]$ReleaseTag = '', [switch]$OrdinaryOnly, [switch]$ManualOnly, [string]$NodePath = '')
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
product-version.json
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
extension/closing-gate.mjs
extension/startup-host.exe
extension/wallpaper-engine.mjs
extension/wallpaper.css
extension/workshop.mjs
extension/update/github.mjs
extension/update/service.mjs
extension/update/storage.mjs
extension/update/policy.mjs
extension/update/guards.mjs
extension/update/notice.mjs
extension/update/notice.ps1
extension/update-entry.mjs
extension/update-entry-runtime.mjs
extension/update/download.mjs
extension/update/transaction.mjs
extension/update/transaction-helper.mjs
extension/update/transaction-zip.mjs
extension/update/transaction-win.ps1
tools/update-workflow.mjs
image-settings.js
index.template.html
media-playback.js
native-scene-playback.js
playback-settings.js
scene-timing.js
shared/defaults.js
shared/limits.mjs
style.css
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
tools/library-settings/11-updates.js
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
tools/update-interlock.psm1
tools/show-error.ps1
修改图片配置.bat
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
    try {return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()} finally {$stream.Dispose();$hash.Dispose()}
}
if ($files -notcontains 'index.template.html' -or ($files -match '^(?:index\.html$|assets/)|\.ico$')) {
    throw '发布包只能包含启动页面模板，不能包含本机启动页面和图标。'
}
# Include the full notices for offline installations.
$requiredNotices = @('LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.en.md')
foreach ($name in $requiredNotices) {
    if ($files -cnotcontains $name) {throw "发布清单缺少许可文件 $name"}
}
# A runtime ZIP contains exactly the allowlist below plus the generated manifest.
# The manifest never includes itself: its integrity comes from the signed ZIP digest.
$hashes=@{}
$payload=@{}
$expanded=0L
$utf8=[Text.UTF8Encoding]::new($false, $true)
$manifestName='managed-files.json'
if ($files.Count -ge 512 -or $files -contains $manifestName) { throw '运行包文件清单超出范围或包含生成文件。' }
foreach ($name in $files) {
    if (!$name -or $name -cnotmatch '\A[A-Za-z0-9_./\u4e00-\u9fff-]+\z' -or $name.Length -gt 120 -or $name -match '(^|/)(?:[.]|Windows(?:/|$)|待删除|备份|memory|node_modules)|[:\\]|[. ]$|\.(?:zip|pkg|zl-prelude-windows-scene|dxs|dll|log|tmp|pending|lock)$' -or $hashes.ContainsKey($name)) {
        throw "发布目录中存在非法或重复路径 $name"
    }
    $source=Join-Path $root $name
    Assert-PlainPath $source
    if (!(Test-Path -LiteralPath $source -PathType Leaf)) {throw "缺少文件 $name"}
    # Snapshot each reviewed input once. Hash, inspect and compress only those same bytes.
    $f=[IO.File]::OpenRead($source)
    try {
        $n=$f.Length
        if ($n -le 0 -or $n -gt 16MB -or ($expanded + $n) -gt 64MB) { throw "文件为空或超出运行包大小限制 $name" }
        $expanded+=$n
        $b=[byte[]]::new([int]$n)
        for ($offset=0; $offset -lt $n;) {
            $chunk=$f.Read($b,$offset,([int]$n-$offset))
            if ($chunk -le 0) { throw "未能完整读取 $name" }
            $offset+=$chunk
        }
        if ($f.ReadByte() -ne -1) { throw "打包期间文件发生变化 $name" }
    } finally { $f.Dispose() }
    $payload[$name]=$b
    $hashes[$name]=Get-ZipDigest ([IO.MemoryStream]::new($b))
    if ($name -ceq 'extension/startup-host.exe') {
        # Compatibility check only. A marker is not a substitute for reviewing the native build.
        $raw=[Text.Encoding]::GetEncoding(28591)
        $marker=$raw.GetString([Text.Encoding]::Unicode.GetBytes('ZL-Prelude-UpdatePrompt-v2'))
        $pe=if ($b.Length -ge 64) { [BitConverter]::ToInt32($b,60) } else { 0 }
        if ($pe -lt 64 -or $pe -gt ($b.Length - 6) -or [BitConverter]::ToUInt16($b,0) -ne 0x5a4d -or
            [BitConverter]::ToUInt32($b,$pe) -ne 0x4550 -or [BitConverter]::ToUInt16($b,($pe+4)) -ne 0x8664 -or
            !$raw.GetString($b).Contains($marker)) {
            throw '启动器不含新版 x64 更新协议。请先在独立目录重新编译、检查本次启动器，不可复用旧版或测试启动器。'
        }
    }

    if ($name -cin $requiredNotices -or $name -like 'licenses/*') {
        $noticeText=$utf8.GetString($b)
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
        $html=$utf8.GetString($b)
        if ([regex]::Matches($html,'__LOCAL_STARTUP_MARK__').Count -ne 1 -or
            [regex]::Matches($html,'(?i)<path\b').Count -ne 1 -or
            $html -cnotmatch '<path fill="#ffffff" d="__LOCAL_STARTUP_MARK__"/>') {
            throw '启动模板必须保留唯一的空标志占位符，请勿用本机生成的页面打包。'
        }
    }
}
# Product identity comes from one bounded local manifest. Do not infer a release
# from UI strings, the legacy host version or an unreviewed URL.
function Read-PublicPin($value) {
    if ($value -isnot [string] -or $value.Length -gt 1024 -or
        $value -cnotmatch '\A-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/]{64}\r?\n)*[A-Za-z0-9+/]{1,64}={0,2}\r?\n-----END PUBLIC KEY-----(?:\r?\n)?\z') {
        throw '只能配置独立的 RSA 3072/4096 SPKI 公钥。切勿放入私钥。'
    }
    $body = ($value -creplace '-----[A-Z ]+-----|[\r\n]', '')
    $keyBytes = [Convert]::FromBase64String($body)
    $hex = [BitConverter]::ToString($keyBytes).Replace('-', '')
    if ([Convert]::ToBase64String($keyBytes) -cne $body -or
        $hex -cnotmatch '\A(?:308201A2300D06092A864886F70D01010105000382018F003082018A0282018100[89A-F][0-9A-F]{767}|30820222300D06092A864886F70D01010105000382020F003082020A0282020100[89A-F][0-9A-F]{1023})0203010001\z') {
        throw '更新公钥格式不符，请从发布工具重新导出，切勿尝试使用私钥。'
    }
    return $body
}
function Read-ProductVersion {
    $path = Join-Path $root 'product-version.json'
    Assert-PlainPath $path
    if ((Get-Item -LiteralPath $path).Length -gt 8192) { throw '版本清单过大。' }
    $bytes = [IO.File]::ReadAllBytes($path)
    if ((Get-ZipDigest ([IO.MemoryStream]::new($bytes))) -cne $hashes['product-version.json']) {
        throw '版本清单在打包中被修改，请重试。'
    }
    $text = [Text.UTF8Encoding]::new($false, $true).GetString($bytes)
    $keys = @('product','version','build','channel','repository','trust','release','emergency')
    # Reject hidden fields, duplicated keys and accidental secret material before archiving.
    $outer = $text -creplace '"[^"]*"', '""'
    if ($outer -cmatch '[^{}:, \tnul"\r\n]' -or $text -cmatch '[^\x09\x0A\x0D\x20-\x7E]|\\(?![rn])|/\*|,\s*[}\]]|PRIVATE KEY' -or
        [regex]::Matches($text, ':').Count -ne $keys.Length) { throw '版本清单含异常字段，请检查。' }
    foreach ($k in $keys) {
        if ([regex]::Matches($text, ('"' + $k + '"\s*:')).Count -ne 1) { throw "版本清单字段异常：$k" }
    }
    $meta = ConvertFrom-Json -InputObject $text
    if ($meta -isnot [pscustomobject] -or $meta.trust -isnot [pscustomobject] -or
        @($meta.PSObject.Properties).Count -ne 6 -or @($meta.trust.PSObject.Properties).Count -ne 2 -or
        !$meta.trust.PSObject.Properties['release'] -or !$meta.trust.PSObject.Properties['emergency']) {
        throw '版本清单结构异常。'
    }
    foreach ($field in @('product','version','build','channel','repository')) {
        if ($meta.$field -isnot [string]) {throw "版本清单字段类型异常：$field"}
    }
    if ($meta.product -cne 'ZL-Prelude-Windows' -or $meta.repository -cne 'Zl-Ai-Yt/zl-startup-animation' -or
        $meta.channel -cne 'stable' -or $meta.version -cnotmatch '\A(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}\z' -or
        $meta.build -cnotmatch '\Arelease\z') { throw '版本、渠道或仓库不符，已停止。' }
    if ($OrdinaryOnly) { throw '完整更新协议不支持无签名的普通提醒包。请保留两份公钥。' }
    $hasKeys = $null -ne $meta.trust.release -or $null -ne $meta.trust.emergency
    if ($hasKeys) {
        $normal = Read-PublicPin $meta.trust.release
        $urgent = Read-PublicPin $meta.trust.emergency
        if ($normal -ceq $urgent) { throw '普通和紧急公钥不能相同。' }
    }
    if ($meta.build -ceq 'release') {
        if ($ReleaseTag -cne ('v' + $meta.version)) { throw '正式包请指定与版本一致的 -ReleaseTag vX.Y.Z。' }
        if (!$hasKeys) { throw '完整更新协议需要两份独立的公钥。' }
    } elseif ($ReleaseTag) {
        throw '开发版本不能作为正式版打包。'
    }
    return $meta
}
$meta = Read-ProductVersion
# Check the same in-memory snapshot that will be compressed, not a second copy.
if (!$NodePath) {
    $nodeName=if ([Environment]::OSVersion.Platform -eq 'Win32NT') {'node.exe'} else {'node'}
    $NodePath=(Get-Command -Name $nodeName -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}
if (![IO.Path]::IsPathRooted($NodePath) -or !(Test-Path -LiteralPath $NodePath -PathType Leaf)) {throw '找不到用于打包预检的本机 Node.js 22+。'}
Assert-PlainPath $NodePath
$verifier=Join-Path $root 'tools/maintainer-update/preflight.mjs'
Assert-PlainPath $verifier
Assert-PlainPath (Join-Path $root 'tools/maintainer-update/release-pins.mjs')
$packet=@{}
foreach ($name in $files) {
    if ($name -clike 'extension/update/*' -or $name -cin @('index.template.html','tools/setup-brand.mjs','extension/app-profile.json','product-version.json','README.md','extension/startup-host.exe')) {
        $packet[$name]=[Convert]::ToBase64String($payload[$name])
    }
}
$mode=if ($ManualOnly) {'manual'} else {'auto'}
$raw=ConvertTo-Json -InputObject $packet -Depth 2 -Compress
$verdict=$raw | & $NodePath $verifier 'pack-preflight' $mode
if ($LASTEXITCODE -ne 0 -or @($verdict).Count -ne 1 -or ($verdict -cne 'ZL-PACK-OK' -and !($ManualOnly -and $verdict -ceq 'ZL-PACK-MANUAL-ONLY'))) {
    throw '打包预检失败，未生成运行包。请检查上方提示。'
}
# Tie the updater's local authority to this exact set of runtime paths; no wildcard upgrades.
$orderedNames=[string[]]$files.Clone()
[Array]::Sort($orderedNames,[StringComparer]::Ordinal)
$membership=Get-ZipDigest ([IO.MemoryStream]::new($utf8.GetBytes([string]::Join([char]10,$orderedNames))))
$pin=[regex]::Matches($utf8.GetString($payload['extension/update/transaction-zip.mjs']),"(?m)^export const MANAGED_PATHS_SHA256 = '([a-f0-9]{64})';\r?$")
if ($pin.Count -ne 1 -or $membership -cne $pin[0].Groups[1].Value) {
    throw "运行文件范围已改变。请先审阅全部变化，再同步 transaction-zip.mjs 中的 MANAGED_PATHS_SHA256。预期值：$membership"
}
$members=foreach ($name in $orderedNames) {
    [ordered]@{path=$name;size=$payload[$name].Length;sha256=$hashes[$name]}
}
$manifest=[ordered]@{schema=1;version=$meta.version;files=@($members)}
$document=ConvertTo-Json -InputObject $manifest -Depth 4 -Compress
$generated=$utf8.GetBytes($document + [char]10)
if ($generated.Length -gt 160KB -or ($expanded+$generated.Length) -gt 64MB) { throw '运行清单或运行包过大。' }
$hashes[$manifestName]=Get-ZipDigest ([IO.MemoryStream]::new($generated))
$payload[$manifestName]=$generated
$files+=$manifestName
Assert-PlainPath $OutputDirectory
[void][IO.Directory]::CreateDirectory($OutputDirectory)
Assert-PlainPath $OutputDirectory
if ($meta.build -ceq 'release') {
    if ([IO.Directory]::GetFileSystemEntries($OutputDirectory).Length -gt 0) {
        throw '正式版请使用全新空输出目录，避免混入旧包。'
    }
    if ($ManualOnly) {
        Write-Warning '仅手动安装包：不发布更新公告，不得当作就地升级附件。'
        $target=Join-Path $OutputDirectory ('ZL-Prelude-Windows-v'+$meta.version+'-MANUAL-ONLY.zip')
    } else {
        $target=Join-Path $OutputDirectory 'ZL-Prelude-Windows.zip'
    }
}
$partial=$target+'.pending'
if(Test-Path -LiteralPath $partial){throw '已存在未完成的压缩包。请检查输出目录。'}
$zip=[IO.Compression.ZipFile]::Open($partial,[IO.Compression.ZipArchiveMode]::Create,[Text.Encoding]::UTF8)
try {
    foreach ($file in $files) {
        $entry=$zip.CreateEntry($file,[IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
        $out=$entry.Open()
        try { $out.Write($payload[$file],0,$payload[$file].Length) } finally { $out.Dispose() }
    }
} finally {$zip.Dispose()}
if ((Get-Item -LiteralPath $partial -Force).Length -gt 32MB) {throw '压缩包超过更新协议上限。'}
$zip=[IO.Compression.ZipFile]::OpenRead($partial)
try {
    if ($zip.Entries.Count -ne $files.Count) {throw '压缩包文件数量不符。'}
    foreach($item in $zip.Entries){
        $name=$item.FullName
        if(!$hashes.ContainsKey($name) -or $item.Length -gt 200*$item.CompressedLength -or (Get-ZipDigest ($item.Open())) -ne $hashes[$name]) {throw "压缩包内容不符 $name"}
        $hashes.Remove($name)
    }
    if ($hashes.Count) {throw '压缩包缺少文件。'}
} finally {$zip.Dispose()}
[IO.File]::Move($partial,$target)
Write-Host "已生成 $target"
Write-Host "已校验 $($files.Count) 个文件，含项目许可和第三方声明。压缩包不含本机图标、启动标志、Wallpaper Engine、壁纸、安装记录及运行数据。"
