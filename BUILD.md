# 本地构建 · Local build

正式 Windows x64 安装包包含已编译的启动器和取帧程序。对应的 C# 与 C++ 源码位于 `extension/host/` 和 `extension/native-wallpaper/`。如需重新编译，请在独立副本中分别运行两处的 `build.cmd`，使用 .NET Framework 4.x 的 x64 C# 编译器及支持 C++20 的 MinGW-w64、windres 和 zlib。原生编译器目录需在 PATH 中。重新编译后必须重新打包与验收。

使用 PowerShell 7 和 Node.js 22+。在工程根目录中执行以下命令，输出目录必须为空。打包器按允许清单读取文件，检查正式公钥、启动器、更新助手依赖与兼容性，生成 `managed-files.json` 并回读 ZIP。`1.0.x` 和 `1.1.x` 使用各自已核对的固定哈希。`v1.1.0` 必须用 `-ManualOnly` 手动首装。后续 `1.1.x` 在线升级包需按实际版本传入 `-ReleaseTag`，去掉 `-ManualOnly`，保持本版的页面模板、图标准备脚本和应用配置文件逐字节一致。未审核的新系列会停止打包。核验后将生成的手动安装 ZIP 原样命名为 `ZL-Prelude-Windows.zip`，再生成 SHA-256。不要将这个手动升级包作为旧版本的原地更新目标签发。

```powershell
& .\tools\pack.ps1 -ReleaseTag v1.1.0 -ManualOnly -OutputDirectory (Join-Path (Get-Location) 'dist')
```

The x64 installer uses the supplied launcher and frame capture binaries. Their C# and C++ sources live in `extension/host/` and `extension/native-wallpaper/`. To rebuild in a separate copy, run the respective `build.cmd` files with the .NET Framework 4.x x64 C# compiler, C++20 MinGW-w64, windres and zlib. Put the native toolchain on PATH. Repackage and repeat acceptance after recompiling.

Run the command above from the project root in PowerShell 7 with Node.js 22+ and an empty output directory. The packer checks the production public keys, launcher, update helper dependency closure and compatibility, packages only listed files, generates `managed-files.json` and reads the ZIP back. The `1.0.x` and `1.1.x` families have separate reviewed hashes. Use `-ManualOnly` for `v1.1.0`. For later `1.1.x` in-place packages, use the actual `-ReleaseTag` without `-ManualOnly` and keep the template, brand preparation script and app profile byte-identical to this baseline. Unreviewed families are rejected. After verification, use the unchanged manual installer bytes under the name `ZL-Prelude-Windows.zip` and calculate SHA-256. Do not sign it as an in-place upgrade for earlier versions.

