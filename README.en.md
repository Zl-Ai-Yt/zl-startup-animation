<p align="center">
  <img src="brand/zl-prelude.png" width="100" height="100" alt="ZL-Prelude-Windows project mark">
</p>

<h1 align="center">ZL-Prelude-Windows</h1>
<p align="center"><strong>v1.0.1 · Startup animation and chat backgrounds for Windows</strong><br>By Zl-Ai-Yt · Personal, non-commercial use</p>

[简体中文](README.md) · **English**　|　[Get started](#get-started) · [Media and interactions](#media-and-interactions) · [Restore and update](#restore-and-update) · [Risks and disclaimer](#risks-and-disclaimer)

Turn a picture, video or interactive scene into an opening sequence that draws the outlines, fills them with color and reveals the chat window. Keep the same media as a background or rotate through a collection on each fresh launch.

> [!NOTE]
> **v1.0.1 installer fix** · This release updates Wallpaper Engine setup only. The launcher, capture helper and animation are unchanged from v1.0.0, so you may still see v1.0.0 in the interface.
>
> Interactive scenes require your own licensed Steam installation of **Wallpaper Engine 2.9.23 or a compatible later version**. If setup detects an older version, update it in Steam, wait for the update to finish and run `安装.bat` again. Setup reads engine files and ChatGPT icons from your computer. Neither is bundled. Do not mix DLLs from different versions.

> [!IMPORTANT]
> This independent, unofficial tool is developed by Zl-Ai-Yt. It is unaffiliated with and has no endorsement from OpenAI, Valve (Steam) or the Wallpaper Engine team. Read [Risks and disclaimer](#risks-and-disclaimer) before use.
>
> **For a preview, stop after step 3.** Running `启动动画.bat` changes shortcut targets. Launching through those shortcuts enables a local debugging interface until ChatGPT exits completely. Use only on a computer you trust.

## Get started

| Requirement | What to prepare |
| --- | --- |
| System | x64 Windows with Windows PowerShell and .NET Framework 4.x. Live scenes also require OS and graphics driver support for Windows Graphics Capture and Direct3D 11. |
| Desktop app | A compatible, locally installed ChatGPT desktop app with a verifiable signature, the required resources and its bundled Node runtime. The web version alone will not work. |
| Settings and preview | Microsoft Edge or Google Chrome. Settings use a separate local browser profile. No developer tools are required. |
| Interactive scenes | A compatible version of Wallpaper Engine installed through Steam. If it is not installed and you only use images or video, press Enter when prompted for the engine folder. |
| Storage | A short, writable, permanent local path with room for engine files, original media, covers and caches. |

### Script guide

The scripts and settings interface use Chinese labels. Keep the original file names.

| File | Purpose | Changes shortcuts? |
| --- | --- | --- |
| `安装.bat` | Prepare local resources | No |
| `修改图片配置.bat` | Choose media, playback, effects and captions | No |
| `预览动画.bat` | Preview in a separate window | No |
| `启动动画.bat` | Connect recognized shortcuts to the launcher | Yes |
| `兼容性自检.bat` | Start the app for a compatibility check, then attempt to close it | No |
| `删除动画.bat` | Disconnect the launcher and attempt to restore original shortcuts | Yes |

### 1. Download and extract

1. On the project's GitHub page, open **Releases → Latest release → Assets**. Download **`ZL-Prelude-Windows.zip`**. GitHub's automatic `Source code` archives are for developers.
2. **Extract the entire ZIP** into a separate folder such as `D:\ZLPrelude`. Avoid running files inside the ZIP or extracting into either application's installation directory. Check that `安装.bat`, `extension` and `tools` are side by side.
3. Save your work. Verify that ChatGPT opens normally through its original shortcut, then exit completely, including the tray icon. To import a wallpaper automatically, start Wallpaper Engine and apply the desired wallpaper to the primary display.

### 2. Prepare local resources

Double-click **`安装.bat`**. It leaves shortcuts alone.

- **For everyone** — Setup checks the desktop app signature and resources. It reads the icon and opening mark locally to generate `assets/chatgpt.ico` and `index.html`. Setup stops if matching resources are unavailable. Do not download replacement files from unknown sources.
- **With Wallpaper Engine** — Setup searches Steam libraries, verifies the required components and copies them into `Windows/wallpaper-engine/`. The first copy can take time.
- **Multiple Steam libraries, missing engine, or an old version reported after updating?** Right-click Wallpaper Engine in your Steam Library and select **Manage → Browse local files**. Wait for Steam to finish updating, then drag the installation folder containing `wallpaper64.exe` onto `安装.bat`. Do not select the copy in this project’s `Windows/wallpaper-engine/` folder.
- **For images and videos only** — Check that setup prepared the icon and startup mark. If prompted for the engine directory, press Enter to skip it. After the “未安装引擎” message, continue to step 3.
- **First wallpaper** — Once the engine is ready, setup tries to import only the active wallpaper on the primary display as a fixed item. It does this only if the first selection has not been attempted and no media library exists. An ambiguous selection, missing file or unsupported type leaves it empty. Setup will not pick another display or an arbitrary Workshop item. Existing libraries are preserved.

### 3. Choose media and preview

1. Open **`修改图片配置.bat`**. In 素材与场景 (Media and scenes), check whether the primary wallpaper is already selected.
2. Choose 固定单个素材 (Fixed) → 导入素材 (Import), 从素材库选择 (Choose from library), or drag in a file. Wait for cover and outline generation. Review 导入结果与互动检查 (Import results and interaction checks).
3. Adjust cropping, opening speed, caption and background visibility in chat. New libraries use 欢迎你的到来 (Welcome) as the default caption. Edit it or clear the field to hide it. Select **保存设置 (Save settings)** or press `Ctrl+S`. Wait for confirmation.
4. Open **`预览动画.bat`** to check the animation, background and caption. Drag the timeline to inspect a moment or press `Esc` to skip to the end. Select 重新播放 (Replay) to start over or 预览设置 (Preview settings) → 前往素材库 (Open library) to edit. Preview works without changing shortcuts.

### 4. Optional shortcut integration

After reviewing the risks below, run **`启动动画.bat`**. It backs up and adjusts recognized shortcuts on the current user's desktop, Start menu and taskbar. It can create a desktop shortcut if needed. **Review the exact paths printed in the console.** This step configures shortcuts without launching ChatGPT or enabling Windows autostart.

Open a listed shortcut. Its name and icon may stay the same, but it runs `extension/startup-host.exe` first and then opens the local ChatGPT app. The Windows app list and some pinned entries may remain unchanged. If the taskbar bypasses the animation, test the desktop shortcut first, then pin it again if needed. Keep the folder in place while connected.

## Media and interactions

- **Fixed or rotating** — 固定单个素材 shows one selection. Under 素材库轮换 (Rotation), enable entries in the image, video, PKG or mixed group. Choose 随机不重复 (Shuffle without repeats) or 按导入顺序 (Import order). Save and test a fresh launch. Switching conversations does not advance the startup queue.
- **Pictures and video** — Supported types include JPEG, PNG, WebP, GIF, APNG, MP4, M4V, WebM, MOV, OGV and Ogg. Playback depends on the available decoders. If import fails, check file integrity and first-frame decoding.
- **PKG and Workshop** — Use 从创意工坊导入 (Import from Workshop) to scan local content or add a wallpaper directory containing `project.json`. When importing files manually, select one `.pkg` with its corresponding `project.json`. That JSON supplies options and cannot play by itself. Use only trusted media you have permission to use.
- **Interaction and audio** — Select an item under 当前壁纸的互动 (Current wallpaper interactions). Review supported effects and explanations, then toggle the ones you want. The engine runs author scripts. Some effects require a real pointer inside the engine window. Save 场景选项 (Scene options), choose 在原引擎窗口预览 (Preview in engine window), then 关闭原版窗口 (Close engine window) when finished. Audio visualization also depends on the engine's recording settings.
- **Quality and frame rate** — Start with 自动（匹配窗口） (Match window) and 跟随屏幕刷新率 (Follow display refresh rate). The target is a ceiling. Engine settings, scene complexity and hardware determine actual frame rate. Select 静态封面 (Static cover) for a still image.
- **Scene backup** — Select 导出场景包 (Export scene) where available. Import the resulting `.zl-prelude-windows-scene` file with 导入素材. Keep the original PKG and project files. The package does not include the engine or grant redistribution rights.

## Restore and update

| Goal | Steps and checks |
| --- | --- |
| Disconnect | Save work and exit ChatGPT, settings and previews. Run **`删除动画.bat`** in the original folder. It attempts to stop related programs from this folder, restore backups and remove shortcuts it created. ChatGPT and Steam stay installed. |
| Resolve conflicts | If an entry was moved, edited or deleted, the script may retain its backup and report a path. Keep the folder and installation records. Compare the reported entry with the backup before retrying. Do not overwrite someone else's changes. |
| Move or remove files | First check that restoration succeeded, the original shortcut works and no pins still point to the launcher. Save any desired settings and media separately. Only then move or remove the local folder. Preview-only users can close the tool and back up their files directly. |
| Future releases | Restore shortcuts in the current folder first. Extract the new package separately, prepare resources, select media, preview and reconnect. Keep installation records and runtime directories separate. |
| After a ChatGPT update | Save work and fully exit the app. Run **`兼容性自检.bat`**. It starts the app, checks the page and styling via the local debugging interface and attempts to close the app. Review the console and `Windows/compat-report.json`. If incompatible, restore shortcuts and wait for a compatible release. |

### Troubleshooting

- **Shortcut does not open** — Check whether the target exists in shortcut properties. If you moved the directory, put it back at its original path and run the restore script. Never redirect the shortcut to an untrusted executable.
- **No animation** — Fully exit the app and try an entry listed in step 4. Check your saved selection, preview it and run compatibility diagnostics separately.
- **Icon or opening mark mismatch** — Verify the desktop installation and compatibility. Do not bypass the checks. If existing generated files conflict with the template, keep a backup and extract to a clean directory.
- **Blank background or cover only** — Confirm your saved selection, engine setup, background mode and interaction results. Reimport an intact source if a package is damaged or lacks the original PKG. If the engine is busy, close this tool's playback and preview windows normally.

## Privacy and local files

The distribution omits official ChatGPT graphics, the Wallpaper Engine runtime, third-party wallpapers, accounts and personal settings. Setup reads local application resources. For engine setup it searches Steam libraries and may read wallpaper settings. The launcher changes page styling and backgrounds at runtime without rewriting program files in the ChatGPT installation directory.

| Path | Possible contents |
| --- | --- |
| `Windows/media-library/`, `Windows/installation/` | Media, covers, outlines, selections, integration records and shortcut backups |
| `Windows/settings-browser-profile/`, `Windows/runtime-temp/`, `Windows/native-output/` | Browser data, caches, startup logs, rendered frames and local paths |
| `Windows/compat-report.json`, `待删除/` | App versions, paths, page diagnostics, discarded files or recovery material. Some installation records may go to `待删除/安装记录/` under the parent directory. |

Settings use a local service. **Do not publish an installed directory, settings URLs containing tokens, full logs or raw reports.** Redact usernames, local paths, page addresses and sensitive content before reporting a problem. The chat app, Steam, wallpaper engine and third-party media may access the network under their own data policies.

## Risks and disclaimer

1. **Third-party terms and rights.** Check the applicable [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/), [brand guidelines](https://openai.com/brand/), [Steam Subscriber Agreement](https://store.steampowered.com/subscriber_agreement/), Wallpaper Engine terms and media licenses. Local access does not grant permission to copy or run a component. If you cannot confirm the required rights, do not use that feature.
2. **Local access.** Connected shortcuts enable a local debugging interface to interact with the page. Even on loopback, software able to reach the interface may view page contents or control the session. Never forward the port or expose it to a network. Avoid shared or untrusted computers. For sensitive work, exit the process completely and use an original, unmodified entry.
3. **Compatibility and data.** App, engine, OS or driver updates may break features at any time. Changing shortcuts, executing scene scripts, writing caches and stopping processes carry risks. Back up first, choose media carefully and restore shortcuts if problems occur.
4. **As provided.** To the extent allowed by law, the author provides no guarantee of continued availability, compatibility, security, error-free operation or any particular effect. You assess and assume the risks. See [sections 6 and 7 of the license](LICENSE) for limitations and rights that cannot be waived.

## License

© 2026 Zl-Ai-Yt. The author's own code is available for free personal use and private modification only. Redistribution, resale and commercial use are prohibited. Share the original project link. Viewing and forking on GitHub remain subject to the [GitHub Terms of Service](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service). Read the [personal non-commercial license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.en.md).

For problems or suggestions, please open an [issue](https://github.com/Zl-Ai-Yt/zl-startup-animation/issues) in this repository.
