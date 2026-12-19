# 本地构建 · Local build

正式 Windows x64 安装包包含已编译的启动器和取帧程序。对应的 C# 与 C++ 源码位于 `extension/host/` 和 `extension/native-wallpaper/`。如需重新编译，请在独立副本中分别运行两处的 `build.cmd`，使用 .NET Framework 4.x 的 x64 C# 编译器及支持 C++20 的 MinGW-w64、windres 和 zlib。原生编译器目录需在 PATH 中。重新编译后必须重新打包与验收。

v1.1.1 使用 PowerShell 7 和 Node.js 22+。在工程根目录运行下列命令，输出目录应为空。打包器按清单检查正式公钥、x64 启动器、更新助手依赖和受保护文件，生成 managed-files.json 并回读安装包。已验收的 ZIP 应原样分发，重新构建的包需另行核验。

```powershell
& .\tools\pack.ps1 -ReleaseTag v1.1.1 -OutputDirectory (Join-Path (Get-Location) 'dist')
```

The x64 installer uses the supplied launcher and frame capture binaries. Their C# and C++ sources live in `extension/host/` and `extension/native-wallpaper/`. To rebuild in a separate copy, run the respective `build.cmd` files with the .NET Framework 4.x x64 C# compiler, C++20 MinGW-w64, windres and zlib. Put the native toolchain on PATH. Repackage and repeat acceptance after recompiling.

Run the command above from the project root in PowerShell 7 with Node.js 22+ and an empty output directory. The packer checks the production public keys, launcher, update helper dependency closure and compatibility, packages only listed files, generates `managed-files.json` and reads the ZIP back. The `1.0.x` and `1.1.x` families have separate reviewed hashes. Use `-ManualOnly` for `v1.1.0`. For later `1.1.x` in-place packages, use the actual `-ReleaseTag` without `-ManualOnly` and keep the template, brand preparation script and app profile byte-identical to this baseline. Unreviewed families are rejected. After verification, use the unchanged manual installer bytes under the name `ZL-Prelude-Windows.zip` and calculate SHA-256. Do not sign it as an in-place upgrade for earlier versions.
Run the command above at the project root with PowerShell 7, Node.js 22+ and an empty output directory. The packer checks the production public keys, x64 launcher, updater dependencies and protected files. It creates managed-files.json and verifies the ZIP against the runtime allowlist. Distribute the accepted ZIP unchanged. Verify any new build separately.

## 升级兼容性 · Upgrade compatibility

v1.0.x 用户需手动升级。v1.1.0 当时以 -ManualOnly 打包，用于首次迁入 1.1 系列。已安装的正式 v1.1.0 支持在满足条件的目录内升级到 v1.1.1。保持 index.template.html、tools/setup-brand.mjs、extension/app-profile.json 和两把生产验证公钥与正式 v1.1.0 一致。客户端需要有效的签名公告并复核正式附件，单独发布 Release 不会触发更新。

Users on v1.0.x must upgrade manually. The -ManualOnly flag applied to the initial migration into v1.1.0. Eligible installations of the published v1.1.0 can update in place to v1.1.1. Keep index.template.html, tools/setup-brand.mjs, extension/app-profile.json and both production verification keys identical to v1.1.0. The client requires a signed notice and verified Release asset before offering the update.
