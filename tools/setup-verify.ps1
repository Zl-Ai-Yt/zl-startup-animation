# Check the local Steam installation without starting it or reading another user's settings.
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$dir=$env:ZL_PRELUDE_WINDOWS_SOURCE_DIR
$exe=Join-Path $dir 'wallpaper64.exe'
$paths=@($exe) + @($env:ZL_PRELUDE_WINDOWS_CHECK_BIN -split ';' | Where-Object { $_ })
foreach ($file in $paths) {
    if ($file -eq $exe) {$path=$exe} else {$path=Join-Path $dir ('bin\'+$file)}
    $s=Get-AuthenticodeSignature -LiteralPath $path
    if ($s.Status -ne 'Valid') {throw ('无法验证本机引擎文件签名，请先在 Steam 中验证文件完整性。'+[IO.Path]::GetFileName($path))}
    if ($path -eq $exe -and $s.SignerCertificate.Subject -notmatch 'Skutta') {throw '未识别的 Wallpaper Engine 签名。'}
}
$running=@(Get-Process -Name wallpaper32,wallpaper64 -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and [IO.Path]::GetDirectoryName($_.Path) -eq $dir.TrimEnd('\')
}).Count -gt 0
$single=$false
try {
    Add-Type -AssemblyName System.Windows.Forms
    $single=([Windows.Forms.Screen]::AllScreens.Length -eq 1)
} catch {}
# Read the numeric Windows version resource only after the publisher/signature checks.
$v=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
[pscustomobject]@{
    running=$running
    single=$single
    fileVersion=@($v.FileMajorPart, $v.FileMinorPart, $v.FileBuildPart, $v.FilePrivatePart)
} | ConvertTo-Json -Compress
