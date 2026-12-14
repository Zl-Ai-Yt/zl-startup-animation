# 第三方组件与许可声明

**简体中文** · [English](THIRD_PARTY_NOTICES.en.md)　|　[ZL-Prelude-Windows v1.0.0](README.md)

本项目的[个人使用许可](LICENSE)只适用于权利人有权许可的自研部分。第三方组件由各自权利人授权。下列声明随源码和 Windows 发行包提供。第三方许可证赋予的权利不受本项目自研部分的限制。

## 取帧程序

`extension/native-wallpaper/capture.exe` 由本项目的 C++ 源码使用 MinGW-w64 工具链编译。以下许可原文随本次构建提供。

| 组件 | 用途和许可文件 |
|---|---|
| MinGW-w64 运行库 | [运行库版权、许可条件与免责声明](licenses/MinGW-w64-runtime.txt) |
| winpthreads | 线程支持。[mingw-w64 项目及 Lockless Inc. 的声明](licenses/winpthreads.txt) |
| zlib 1.3.2 | 压缩处理。[Jean-loup Gailly 和 Mark Adler 的许可声明](licenses/zlib.txt) |
| GCC 运行库和 libstdc++ | 适用 [GNU GPL 第 3 版](licenses/GPL-3.0.txt)或后续版本以及 [GCC 运行库例外第 3.1 版](licenses/GCC-Runtime-Exception-3.1.txt)。具体范围见[上游说明](https://gcc.gnu.org/onlinedocs/libstdc++/manual/license.html) |
| MinGW-w64 声明中提及的 Wine 头文件和 IDL | 随附 [GNU LGPL 第 2.1 版](licenses/LGPL-2.1.txt)，供查阅适用条款 |

这些许可文本用于说明各自组件的授权范围。自研代码的许可见根目录的 `LICENSE`。

## 设置界面图标

设置页 `tools/library-settings/01-state.js` 中的上传、下载、滑杆、随机播放等图形与 [Feather](https://github.com/feathericons/feather) 的对应图形相符。为保留相关署名，随附 [Feather 的 MIT 许可原文](licenses/Feather.txt)。

Copyright (c) 2013-2023 Cole Bemis

## 用户本机的应用与素材

本项目的许可不授予 ChatGPT、Wallpaper Engine、其他第三方应用、商标、标志、壁纸或用户导入素材的使用或再分发权。这些内容的权利归各自权利人所有。请遵守各自适用的许可和使用条款。

## 维护说明

更新工具链、静态链接库或图标时，请按实际使用的版本重新核对许可。保留适用的许可原文，并同步更新本文件、源码仓库的文件清单、打包规则及发布检查。发布前需确认源码和压缩包均含相关文件。
