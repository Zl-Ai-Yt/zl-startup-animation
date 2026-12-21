<p align="center"><img src="brand/zl-prelude.png" width="96" height="96" alt="ZL-Prelude-Windows"></p>

# ZL-Prelude-Windows v1.1.4

[简体中文](README.md) · **English** · [Download the installer](https://github.com/Zl-Ai-Yt/zl-startup-animation/releases) · [Report an issue](https://github.com/Zl-Ai-Yt/zl-startup-animation/issues)

Turn an image, a video or an interactive scene into an opening animation that develops from outlines into color. The same media can stay on screen as your ChatGPT background. Pin one item or rotate through your library on each fresh launch.

**Unofficial software.** Zl-Ai-Yt developed this project independently. It has no affiliation with or endorsement from OpenAI, Valve (Steam) or the Wallpaper Engine team. Personal, non-commercial use only. Previewing requires no shortcut changes.

> **Users on v1.0.x must upgrade manually the first time.** Follow “Manual upgrade” below to back up your data and restore your original shortcuts. Do not extract over the old version. For subsequent updates, open **Update Center** in settings with `修改图片配置.bat`. This entry remains available when there is no room in the title bar.

## What’s new

- **Earlier update checks.** With automatic checks enabled, Prelude checks for updates in parallel with startup. Launch proceeds without waiting for the network. Standard and important reminders respect your preferences and appear after the opening animation.
- **Uninterrupted playback.** Verified restrictions that apply before launch is approved take effect within their stated scope. A later restriction is saved and announced without interrupting the approved opening or interactive scene. Prelude checks it again on the next launch.
- **Title bar download.** When a verified update is available and the title bar has room, select 下载更新 (Download update) to open the download section in Update Center. You can retry a failed download. Installation still requires your confirmation.

## How to upgrade

For an eligible installation, run `修改图片配置.bat` in the installed `ZL-Prelude\app` directory and select 更新中心 (Update Center) → 检查更新 (Check for updates). Once a signed notice is available, follow the prompts to download and install. For a manual upgrade, get the installer ZIP from [Releases](https://github.com/Zl-Ai-Yt/zl-startup-animation/releases), verify the accompanying SHA-256 checksum and follow the README. Extract to a new directory.

**Existing update verification rules still apply.** Only a verified, unexpired emergency notice that explicitly restricts your installed version can pause the specified interactive scenes or startup enhancements. This affects ZL Prelude only. You can still open the official ChatGPT app from Windows Start. Installation always requires your confirmation.

### Upgrading from v1.1.0

v1.1.4 retains the launch fix from v1.1.1. The launcher requires a single verified `App` entry in the official manifest. On the first launch from an integrated shortcut, it corrects an old `!Skydive` target to `!App` after verifying the package, executable path and signature. If verification fails, keep the installation records and open ChatGPT from Windows Start. You can leave Skydive disabled.

## First installation

Use x64 Windows with Windows PowerShell, .NET Framework 4.x, a compatible ChatGPT desktop app and Edge or Chrome. The app must pass local signature and resource checks and include a compatible Node runtime. Use a standard account and a short path on a local fixed NTFS drive. Allow space for media, the engine and update backups. Interactive scenes require a compatible version of Wallpaper Engine 2.9.23 or later installed through Steam, Windows Graphics Capture and Direct3D 11.

1. Download **`ZL-Prelude-Windows.zip`** from Releases and verify its SHA-256 against `ZL-Prelude-Windows.zip.sha256`. GitHub’s Source code archives are for source inspection. Fully extract the installer ZIP and double-click **`安装.bat`** in the extracted folder.
2. Check the displayed Windows account and recommended location. **Press Enter** to accept the recommendation, or enter the full path of a local parent folder outside the extracted package. The installer can create missing folders when safe. The final path is **`<selected folder>\ZL-Prelude\app`**. Do not append `ZL-Prelude` or `app` to your input. Choose a different location if an installation already exists.
3. The recommended location supports in-place updates when it passes safety checks. If other accounts could replace a directory, or safety cannot be established, press `R` to choose again, Enter for an available recommendation or `Q` to cancel. When offered, `M` continues with manual updates only. Do not change drive permissions or run as administrator to force installation.
4. After verifying the installed copy, setup prepares `assets/chatgpt.ico` and `index.html` from the local ChatGPT app. If Wallpaper Engine is detected, it prepares components under `Windows/wallpaper-engine/` and tries to import the primary wallpaper on first setup. Choose media manually if needed. Do not mix DLLs from different versions.
   - If the engine is missing, enter the folder containing `wallpaper64.exe` or **press Enter to skip it**. The message “安装完成，图片和视频可用” means pictures and videos are ready.
   - For interactive scenes, install Wallpaper Engine through Steam later and run `安装.bat` from the installed `ZL-Prelude\app` to add the components. Your existing media library is preserved.
5. Wait for **准备完成** (ready), then open the displayed **`ZL-Prelude\app`** folder. Run all subsequent commands there. Keep this folder and the installation records in its parent in place. The extracted package is left intact. To prepare local resources again, run `安装.bat` inside the installed `app` folder.

## Media, preview and launch

If you selected the desktop during setup, open **`Desktop\ZL-Prelude\app\修改图片配置.bat`**. The copy in the extracted folder will direct you to the installed folder. The Workshop browser detects your Steam library automatically. Scene covers require the Wallpaper Engine components prepared for this installation. If they are missing, run `安装.bat` in the installed `app` folder and rescan the Workshop.

- Open **`修改图片配置.bat`**. In 素材与场景, select 固定单个素材 (fixed) or 素材库轮换 (rotation). Wait for covers and outlines after import. Adjust the caption, fit and background visibility, then click 保存设置 (save settings) or press `Ctrl+S`. Rotation supports import order and shuffle without repeats. Switching conversations does not advance the queue.
- Try PNG, JPEG, WebP or GIF images and MP4 or WebM videos. Playback depends on available codecs. Import scenes from the local Workshop or select a trusted `.pkg` with its matching `project.json`. The JSON file alone cannot play. Only use media you have rights to. Interaction, audio, scripts and native previews depend on the scene, engine and hardware.
- Run **`预览动画.bat`** to check the opening, background and caption. Scrub the timeline or press `Esc` to skip to the end. You can preview before changing shortcuts.
- **Optional shortcut integration.** Save work and fully exit ChatGPT, preview and settings. Run **`启动动画.bat`**. It backs up and adjusts recognized current-user shortcuts and may create a desktop entry. Check the paths listed, then launch from an integrated shortcut. Some pinned entries may still open the original app. This does not enable Windows autostart.

### Test a cold start without changing shortcuts

1. Extract the entire ZIP to a new folder. Run `安装.bat` and enter an unused parent folder outside the extracted package and any existing installation. In the new `ZL-Prelude\app`, run `修改图片配置.bat`, select media and save. Skip both `启动动画.bat` and `删除动画.bat` for this test.
2. Save your work, close settings and preview, then quit ChatGPT from the system tray. Once Task Manager shows no remaining `ChatGPT.exe` or `startup-host.exe` processes, double-click **`extension\startup-host.exe`** in the new copy. Check the opening animation and chat background. This uses your usual ChatGPT account and the local debugging interface described under Privacy below.
3. Quit ChatGPT from the tray again. Wait for the launcher to exit, then open **ChatGPT** from Windows Start. The test copy keeps its own ZL-Prelude settings and leaves your existing shortcuts unchanged.

## Update Center

**`修改图片配置.bat` → 更新中心 (Update Center) → 检查更新 (Check for updates)**. Automatic checks, when enabled, run in parallel after the initial environment checks and remain at least six hours apart. Ordinary reminders wait for the animation to finish. There is no resident update service.

### If startup enhancements are paused

- If a valid restriction is already cached, a prompt appears before playback. Depending on whether the installer can be verified, you can start the download or open Update Center. You can also open the original ChatGPT app.
- If a notice arrives during playback, you can click the Windows notification. If you miss it or the animation has not finished, run `修改图片配置.bat` in the installed folder and open Update Center. If the download cannot be verified, check again or download manually from the [Releases page](https://github.com/Zl-Ai-Yt/zl-startup-animation/releases).
- **A cached restriction can last offline for up to 6 hours from the last successful confirmation of the emergency notice.** The launcher consults verified local records before allowing playback, so restarting offline can still leave the animation paused. Restarting does not reset the timer. The pause ends at the six-hour limit, when the notice expires, upon verified withdrawal, or when the installed version falls outside the affected range.
- If a notice recheck fails because of a connection or signature error, the pause ends immediately. If the notice was verified and only the ZIP download failed, the restriction can remain active. Retry the download. A successful recheck can reinstate a restriction that still applies.

### Download and installation

1. When an eligible update is offered at a supported location, click 下载更新 (download). A retry rechecks the signed announcement and release asset online first. A retained ZIP is reused only when bound to this installation and the active target, after signature, path, size and SHA-256 checks. Expired or withdrawn offers and failed online checks cannot authorize a cached install.
2. After 已下载并通过校验 (downloaded and verified), save work, click 关闭程序并更新 (close and update) and confirm. **Each installation requires fresh confirmation.** Exit ChatGPT including its tray process, preview and settings yourself. Stay online and wait for the update and self-check to finish before reopening.
3. When staging is present, use 打开下载暂存文件夹 (open download staging) to locate `Windows/update-download/`. Do not install from it. Windows retains up to eight entries totaling 128 MiB. If full or unfamiliar, follow the on-screen checks or upgrade manually. Keep unknown files, links, `Windows/updates/` and recovery data intact.

In-place updates replace managed files and preserve media, settings and shortcut backups. They require an intact `managed-files.json`, a working Node 22+ runtime, standard privileges and a suitable location. Release announcements and emergency notices use separate public keys. Upgrade manually if the location, version or local resources are incompatible.

### Interrupted updates

If recovery is required, stop installing, uninstalling or cleaning up. Keep `app` and its sibling `.zl-prelude-update-…`. Use the original ChatGPT entry in the Windows app list. Save work, fully exit related programs and confirm the update has stopped. Obtain the installer ZIP for the **same version you had before the update** from Releases, verify it independently and extract it to a fresh folder. Experienced users can run `node "<verified extraction folder>\extension\update\transaction.mjs" --recover-from-clean` from the interrupted `app` directory in PowerShell with trusted Node.js 22+, replacing the placeholder including angle brackets. If verification or recovery fails, retain the files and report redacted details in Issues.

## Restore the original app, uninstall or upgrade manually

1. Back up originals and settings. `Windows/media-library/` holds imported media and selections. `Windows/installation/` holds shortcut backups. Save work and fully exit ChatGPT including the tray process, settings and preview. Wait for updates to finish.
2. If you integrated shortcuts, run **`删除动画.bat`** in the **original integration directory**. It attempts to stop related local processes, restore backups and remove entries it created. Resolve reported conflicts before removing the old folder or backups.
3. Verify that the original entry works, no pinned items reference the launcher and recovery is unnecessary. To uninstall, move only this installation’s dedicated `ZL-Prelude` folder to the Recycle Bin. Preview-only users can skip shortcut restoration. Leave the selected parent folder in place. ChatGPT, Steam and Wallpaper Engine remain installed.
4. **Manual upgrade.** Keep your old backup. Follow “First installation” using an available location. Reimport media, check settings, preview and reconnect shortcuts if desired. Old data is not migrated automatically. Do not copy installation records, staging or update state.

## Privacy, risks and license

Integrated launches use a local debugging interface until the app exits completely. Local programs that can access it may read the page or control the session. Do not forward ports, expose them to the network or use the tool in shared or untrusted environments. For sensitive work, fully quit and launch from the original entry. Settings use a local service. Never share token-bearing URLs, installation directories, backups, media, complete logs or reports.

Update checks request public information from GitHub and download selected assets. GitHub can see routine network information. Update requests exclude chats, settings tokens, media and local paths. Third-party applications and wallpapers may connect independently. The software is supplied as is. System, driver and application updates can affect compatibility. Back up first.

© 2026 Zl-Ai-Yt. Original code is for free personal use and private modification only. Redistribution, resale and commercial use are prohibited. Share the project link. See the [personal non-commercial license](LICENSE) and [third-party notices and credits](THIRD_PARTY_NOTICES.en.md). Rights under GitHub’s terms and third-party licenses are preserved. The archive excludes ChatGPT/OpenAI icons, Wallpaper Engine components and user wallpapers. Observe the [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/), [brand guidelines](https://openai.com/brand/), [Steam Subscriber Agreement](https://store.steampowered.com/subscriber_agreement/), [GitHub Terms of Service](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) and media licenses.

