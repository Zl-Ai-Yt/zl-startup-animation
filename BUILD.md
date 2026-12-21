# 本地构建 · Local build

正式 Windows x64 安装包包含已编译的启动器和取帧程序。对应的 C# 与 C++ 源码位于 `extension/host/` 和 `extension/native-wallpaper/`。如需重新编译，请在独立副本中分别运行两处的 `build.cmd`，使用 .NET Framework 4.x 的 x64 C# 编译器及支持 C++20 的 MinGW-w64、windres 和 zlib。原生编译器目录需在 PATH 中。重新编译后必须重新打包与验收。

v1.1.4 使用 PowerShell 7 和 Node.js 22+。在工程根目录运行下列命令，输出目录应为空。打包器按清单检查正式公钥、x64 启动器、更新助手依赖和受保护文件，生成 managed-files.json 并回读安装包。已验收的 ZIP 应原样分发，重新构建的包需另行核验。

```powershell
& .\tools\pack.ps1 -ReleaseTag v1.1.4 -OutputDirectory (Join-Path (Get-Location) 'dist')
```

The x64 installer uses the supplied launcher and frame capture binaries. Their C# and C++ sources live in `extension/host/` and `extension/native-wallpaper/`. To rebuild in a separate copy, run the respective `build.cmd` files with the .NET Framework 4.x x64 C# compiler, C++20 MinGW-w64, windres and zlib. Put the native toolchain on PATH. Repackage and repeat acceptance after recompiling.

Run the command above from the project root in PowerShell 7 with Node.js 22+ and an empty output directory. The packer checks the production verification keys, x64 launcher, updater dependencies and protected files. It creates `managed-files.json` and verifies the ZIP against the runtime allowlist. Distribute the verified ZIP unchanged. Verify any new build separately.

## 升级兼容性 · Upgrade compatibility

v1.1.4 使用上方的正式打包命令，输出 `ZL-Prelude-Windows.zip`。`-ManualOnly` 用于 v1.1.0 首次迁入 1.1 系列时的手动安装包。v1.1.4 保留原地更新能力。普通更新由后续签名公告的类型决定，打包时不加 `-ManualOnly` 或 `-OrdinaryOnly`。

保持 `index.template.html`、`tools/setup-brand.mjs`、`extension/app-profile.json` 和两把生产验证公钥与正式 v1.1.0 一致。v1.0.x 用户需手动升级。符合条件的 v1.1.x 客户端需要有效签名公告和匹配的正式附件才能提供原地更新。仅发布 Release 不会触发客户端更新。

For v1.1.4, use the command above and keep the output name `ZL-Prelude-Windows.zip`. The `-ManualOnly` flag applied to the initial migration into v1.1.0. v1.1.4 supports in-place updates. The signed notice determines whether the update is ordinary. Omit both `-ManualOnly` and `-OrdinaryOnly`.

Keep `index.template.html`, `tools/setup-brand.mjs`, `extension/app-profile.json` and both production verification keys identical to the published v1.1.0 baseline. Users on v1.0.x must upgrade manually. Eligible v1.1.x clients require a signed notice and a matching release asset. Publishing a Release alone does not trigger an update.
