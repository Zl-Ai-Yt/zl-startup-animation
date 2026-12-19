$ErrorActionPreference = 'Stop'

function Assert-AnimationIconPath {
    param([Parameter(Mandatory=$true)][string]$Path, [string]$Root, [switch]$AllowMissing, [switch]$ReadOnly)
    if ($Path -match '[\x00-\x1f]' -or -not [IO.Path]::IsPathRooted($Path) -or $Path.StartsWith('\\?\')) { throw ('Invalid icon path: ' + $Path) }
    $Full = [IO.Path]::GetFullPath($Path)
    if ($Root) {
        $RootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
        if (-not $Full.Equals($RootFull,[StringComparison]::OrdinalIgnoreCase) -and -not $Full.StartsWith($RootFull+'\',[StringComparison]::OrdinalIgnoreCase)) { throw ('Icon path leaves package: ' + $Full) }
    }
    $Current = $Full
    while ($Current) {
        if (Test-Path -LiteralPath $Current) {
            $Item = Get-Item -LiteralPath $Current -Force
            if (($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw ('Icon path is a link: ' + $Current) }
            if (-not $Item.PSIsContainer -and -not $ReadOnly) {
                if ('PreludeLifecycle.DirectoryIdentity' -as [type]) {
                    $single=[PreludeLifecycle.DirectoryIdentity]::SingleLink($Current)
                } else {
                    # Standalone, read-only checks may run before lifecycle initialization.
                    $links=@(& (Join-Path $env:SystemRoot 'System32\fsutil.exe') hardlink list $Current 2>$null)
                    $single=$LASTEXITCODE -eq 0 -and $links.Count -eq 1
                }
                if (!$single) { throw ('Icon file is not independent: ' + $Current) }
            }
        } elseif ($Current -eq $Full -and -not $AllowMissing) { throw ('Icon path not found: ' + $Full) }
        $Parent = Split-Path -Parent $Current
        if ($Parent -eq $Current) { break }
        $Current = $Parent
    }
    return $Full
}

function Initialize-AnimationIconReader {
    param([Parameter(Mandatory=$true)][string]$PackageRoot)
    if ('ZLPreludeWindows.PersistentShortcutIcon' -as [type]) { return }
    # CodeDOM's compiler writes scratch files. Keep those in this package.
    $CompileRoot = Join-Path $PackageRoot 'Windows\runtime-temp\icon-compiler'
    Assert-AnimationIconPath -Path $CompileRoot -Root $PackageRoot -AllowMissing | Out-Null
    if (-not (Test-Path -LiteralPath $CompileRoot)) { [IO.Directory]::CreateDirectory($CompileRoot) | Out-Null }
    Assert-AnimationIconPath -Path $CompileRoot -Root $PackageRoot | Out-Null
    $PreviousTemp = $env:TEMP; $PreviousTmp = $env:TMP
    try {
        $env:TEMP = $CompileRoot; $env:TMP = $CompileRoot
        Add-Type -ReferencedAssemblies 'System.Drawing' -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;

namespace ZLPreludeWindows {
    public static class PersistentShortcutIcon {
        const int Limit = 16 * 1024 * 1024;
        delegate bool ResourceCallback(IntPtr module, IntPtr type, IntPtr name, IntPtr parameter);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern IntPtr LoadLibraryExW(string filename, IntPtr file, uint flags);
        [DllImport("kernel32.dll", SetLastError=true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool FreeLibrary(IntPtr module);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool EnumResourceNamesW(IntPtr module, IntPtr type, ResourceCallback callback, IntPtr parameter);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern IntPtr FindResourceW(IntPtr module, IntPtr name, IntPtr type);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern uint SizeofResource(IntPtr module, IntPtr resource);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern IntPtr LockResource(IntPtr resource);

        sealed class ResourceName {
            public int Id;
            public string Text;
        }
        static List<ResourceName> Names(IntPtr module) {
            List<ResourceName> names = new List<ResourceName>();
            ResourceCallback callback = delegate(IntPtr ignored, IntPtr type, IntPtr name, IntPtr parameter) {
                long raw = name.ToInt64();
                names.Add(raw >= 0 && raw <= 65535 ? new ResourceName { Id=(int)raw } : new ResourceName { Text=Marshal.PtrToStringUni(name) });
                return true;
            };
            EnumResourceNamesW(module, new IntPtr(14), callback, IntPtr.Zero);
            GC.KeepAlive(callback);
            return names;
        }
        static byte[] ResourceBytes(IntPtr module, IntPtr name, int type) {
            IntPtr resource = FindResourceW(module, name, new IntPtr(type));
            if (resource == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Icon resource not found");
            uint length = SizeofResource(module, resource);
            if (length == 0 || length > Limit) throw new InvalidDataException("Invalid icon resource size");
            IntPtr data = LockResource(LoadResource(module, resource));
            if (data == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot read icon resource");
            byte[] result = new byte[(int)length];
            Marshal.Copy(data, result, 0, result.Length);
            return result;
        }
        static ushort Word(byte[] bytes, int offset) { return BitConverter.ToUInt16(bytes, offset); }

        public static byte[] Read(string path, int index) {
            if (String.Equals(Path.GetExtension(path), ".ico", StringComparison.OrdinalIgnoreCase)) {
                if (new FileInfo(path).Length > Limit) throw new InvalidDataException("Icon file is too large");
                byte[] bytes = File.ReadAllBytes(path);
                Validate(bytes);
                return bytes;
            }
            // Map resources as data only. Do not load imports or execute DllMain.
            IntPtr module = LoadLibraryExW(path, IntPtr.Zero, 0x00000002 | 0x00000020);
            if (module == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot read icon source");
            IntPtr allocated = IntPtr.Zero;
            try {
                IntPtr name;
                if (index < 0) {
                    long resourceId = -(long)index;
                    if (resourceId < 1 || resourceId > 65535) throw new InvalidDataException("Invalid negative icon resource ID");
                    name = new IntPtr(resourceId);
                } else {
                    List<ResourceName> names = Names(module);
                    if (index >= names.Count) throw new InvalidDataException("Icon index is out of range");
                    ResourceName selected = names[index];
                    if (selected.Text == null) name = new IntPtr(selected.Id);
                    else { allocated = Marshal.StringToHGlobalUni(selected.Text); name = allocated; }
                }
                byte[] group = ResourceBytes(module, name, 14);
                if (group.Length < 6 || Word(group,0) != 0 || Word(group,2) != 1) throw new InvalidDataException("Invalid group icon");
                int count = Word(group,4);
                if (count < 1 || count > 256 || group.Length < 6 + count * 14) throw new InvalidDataException("Invalid group icon directory");
                List<byte[]> images = new List<byte[]>();
                int total = 6 + count * 16;
                for (int i=0; i<count; i++) {
                    int entry = 6 + i * 14;
                    byte[] image = ResourceBytes(module, new IntPtr(Word(group,entry+12)), 3);
                    total = checked(total + image.Length);
                    if (total > Limit) throw new InvalidDataException("Icon output is too large");
                    images.Add(image);
                }
                using (MemoryStream stream = new MemoryStream(total)) {
                    using (BinaryWriter writer = new BinaryWriter(stream)) {
                        writer.Write((ushort)0); writer.Write((ushort)1); writer.Write((ushort)count);
                        int imageOffset = 6 + count * 16;
                        for (int i=0; i<count; i++) {
                            int entry = 6 + i * 14;
                            writer.Write(group[entry]); writer.Write(group[entry+1]);
                            writer.Write(group[entry+2]); writer.Write((byte)0);
                            writer.Write(Word(group,entry+4)); writer.Write(Word(group,entry+6));
                            writer.Write((uint)images[i].Length); writer.Write((uint)imageOffset);
                            imageOffset += images[i].Length;
                        }
                        foreach (byte[] image in images) writer.Write(image);
                        byte[] result = stream.ToArray();
                        Validate(result);
                        return result;
                    }
                }
            } finally {
                if (allocated != IntPtr.Zero) Marshal.FreeHGlobal(allocated);
                FreeLibrary(module);
            }
        }

        public static void Validate(byte[] bytes) {
            if (bytes == null || bytes.Length < 22 || bytes.Length > Limit || Word(bytes,0) != 0 || Word(bytes,2) != 1) throw new InvalidDataException("Invalid ICO header");
            int count = Word(bytes,4);
            if (count < 1 || count > 256 || bytes.Length < 6 + count * 16) throw new InvalidDataException("Invalid ICO directory");
            for (int i=0; i<count; i++) {
                int entry = 6 + i * 16;
                uint length = BitConverter.ToUInt32(bytes,entry+8), offset = BitConverter.ToUInt32(bytes,entry+12);
                if (length == 0 || offset < 6 + count * 16 || (long)offset + length > bytes.Length) throw new InvalidDataException("Invalid ICO image range");
            }
            // Force the Windows/.NET icon decoder to render the result.
            using (MemoryStream stream = new MemoryStream(bytes,false))
            using (Icon icon = new Icon(stream,32,32))
            using (Bitmap bitmap = icon.ToBitmap()) {
                if (bitmap.Width < 1 || bitmap.Height < 1) throw new InvalidDataException("Cannot render ICO");
            }
        }

        public static string[] ResourceIds(string path) {
            IntPtr module = LoadLibraryExW(path,IntPtr.Zero,0x00000002 | 0x00000020);
            if (module == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                List<string> names = new List<string>();
                foreach (ResourceName item in Names(module)) names.Add(item.Text == null ? item.Id.ToString() : item.Text);
                return names.ToArray();
            } finally { FreeLibrary(module); }
        }
    }
}
'@ | Out-Null
    } finally { $env:TEMP = $PreviousTemp; $env:TMP = $PreviousTmp }
}

function Get-AnimationPersistentIcon {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string]$PackageRoot,
        [string]$SourceTarget,
        [string]$IconLocation,
        [Parameter(Mandatory=$true)][ValidateRange(1,9999)][int]$Number
    )
    $PackageRoot = Assert-AnimationIconPath -Path $PackageRoot
    $DestinationRoot = Join-Path $PackageRoot 'Windows\installation\icons'
    $Destination = Join-Path $DestinationRoot ($Number.ToString('D4')+'.ico')
    Assert-AnimationIconPath -Path $Destination -Root $PackageRoot -AllowMissing | Out-Null
    if (Test-Path -LiteralPath $Destination) { throw ('Persistent icon already exists: ' + $Destination) }
    Initialize-AnimationIconReader -PackageRoot $PackageRoot
    $Candidates = New-Object 'Collections.Generic.List[object]'
    $Source = if ($SourceTarget) { [Environment]::ExpandEnvironmentVariables($SourceTarget.Trim().Trim('"')) } else { '' }
    if ($IconLocation) {
        $Raw = $IconLocation.Trim()
        $Index = 0
        if ($Raw -match '^(.*),\s*(-?\d+)\s*$') {
            $Raw = $Matches[1]
            try { $Index = [int]$Matches[2] } catch { $Raw = '' }
        }
        $Raw = [Environment]::ExpandEnvironmentVariables($Raw.Trim().Trim('"')).TrimStart('@')
        if (-not $Raw) { $Raw = $Source }
        if ($Raw) { $Candidates.Add([pscustomobject]@{path=$Raw;index=$Index}) }
    }
    if ($Source) { $Candidates.Add([pscustomobject]@{path=$Source;index=0}) }
    $Candidates.Add([pscustomobject]@{path=(Join-Path $PackageRoot 'assets\chatgpt.ico');index=0})
    $Bytes = $null
    foreach ($Candidate in $Candidates) {
        try {
            $CandidatePath = [string]$Candidate.path
            if (-not [IO.Path]::IsPathRooted($CandidatePath)) {
                if (-not $Source -or -not [IO.Path]::IsPathRooted($Source)) { continue }
                $CandidatePath = Join-Path (Split-Path -Parent $Source) $CandidatePath
            }
            $CandidatePath = Assert-AnimationIconPath -Path $CandidatePath -ReadOnly
            $Bytes = [ZLPreludeWindows.PersistentShortcutIcon]::Read($CandidatePath,[int]$Candidate.index)
            if ($Bytes) { break }
        } catch {
            Write-Verbose ('Cannot extract icon from '+$Candidate.path+': '+$_.Exception.Message)
        }
    }
    if (-not $Bytes) { throw 'No readable original icon or packaged ChatGPT icon was found.' }
    Assert-AnimationIconPath -Path $DestinationRoot -Root $PackageRoot -AllowMissing | Out-Null
    if (-not (Test-Path -LiteralPath $DestinationRoot)) { [IO.Directory]::CreateDirectory($DestinationRoot) | Out-Null }
    Assert-AnimationIconPath -Path $DestinationRoot -Root $PackageRoot | Out-Null
    Assert-AnimationIconPath -Path $Destination -Root $PackageRoot -AllowMissing | Out-Null
    $Stream = New-Object IO.FileStream($Destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $Stream.Write($Bytes,0,$Bytes.Length); $Stream.Flush($true) } finally { $Stream.Dispose() }
    Assert-AnimationIconPath -Path $Destination -Root $PackageRoot | Out-Null
    [ZLPreludeWindows.PersistentShortcutIcon]::Validate([IO.File]::ReadAllBytes($Destination))
    return ($Destination+',0')
}

Export-ModuleMember -Function Get-AnimationPersistentIcon

