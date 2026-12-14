# Third-party components and license notices

[简体中文](THIRD_PARTY_NOTICES.md) · **English**　|　[ZL-Prelude-Windows v1.0.0](README.en.md)

The [personal license](LICENSE) applies only to the project's own work that the rights holder can license. Third-party components are licensed by their respective rights holders. These notices accompany the source and Windows distribution. The project's restrictions do not limit rights granted by the separate third-party licenses.

## Frame capture

The project builds `extension/native-wallpaper/capture.exe` from its C++ source using the MinGW-w64 toolchain. The following license texts accompany this build.

| Component | Purpose and license |
| --- | --- |
| MinGW-w64 runtime | [Runtime copyright, license terms and disclaimers](licenses/MinGW-w64-runtime.txt) |
| winpthreads | Thread support. [Notices from the mingw-w64 project and Lockless Inc.](licenses/winpthreads.txt) |
| zlib 1.3.2 | Compression. [License notice by Jean-loup Gailly and Mark Adler](licenses/zlib.txt) |
| GCC runtime and libstdc++ | [GNU GPL version 3](licenses/GPL-3.0.txt) or later with the [GCC Runtime Library Exception version 3.1](licenses/GCC-Runtime-Exception-3.1.txt). See [upstream guidance](https://gcc.gnu.org/onlinedocs/libstdc++/manual/license.html) for scope. |
| Wine headers and IDL referenced by the MinGW-w64 notices | The [GNU LGPL version 2.1](licenses/LGPL-2.1.txt) is included for the applicable terms. |

These texts describe the licenses of their respective components. The project author's own work is covered by `LICENSE` in the root directory.

## Settings icons

The upload, download, sliders, shuffle and other shapes in `tools/library-settings/01-state.js` match the corresponding [Feather](https://github.com/feathericons/feather) icons. The [Feather MIT license](licenses/Feather.txt) is included for attribution.

Copyright (c) 2013-2023 Cole Bemis

## Locally installed applications and media

This project license does not grant rights to use or redistribute ChatGPT, Wallpaper Engine, other third-party applications, trademarks, logos, wallpapers or user-imported materials. They belong to their respective rights holders. Follow each applicable license and set of terms.

## Maintenance

When changing the toolchain, statically linked libraries or icons, verify the licenses against the actual versions. Retain applicable license texts and update the notices, source file list, packaging rules and release checks. Verify that both source and distribution contain the relevant files before release.
