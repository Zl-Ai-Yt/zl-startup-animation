# 更新日志 · Changelog

## v1.1.4

- **更早检查更新**　启用自动检查后，Prelude 在启动时并行检查更新。启动不等待网络返回，普通和重要更新会在开场动画结束后按提醒偏好显示。
- **已经开始的播放继续进行**　放行前已确认且适用于当前版本的限制按公告范围生效。放行后收到的限制只会提示并保存，已获准的开场动画和互动场景会继续播放。下次启动会重新核验。
- **标题栏下载入口**　有可验证的新版附件且标题栏有足够空间时，点击「下载更新」可直达更新中心的下载区域。下载失败可以重试，安装前仍需确认。

- **Earlier update checks.** With automatic checks enabled, Prelude checks for updates in parallel with startup. Launch proceeds without waiting for the network. Standard and important reminders respect your preferences and appear after the opening animation.
- **Uninterrupted playback.** Verified restrictions that apply before launch is approved take effect within their stated scope. A later restriction is saved and announced without interrupting the approved opening or interactive scene. Prelude checks it again on the next launch.
- **Title bar download.** When a verified update is available and the title bar has room, select 下载更新 (Download update) to open the download section in Update Center. You can retry a failed download. Installation still requires your confirmation.

## v1.1.3

- **未登录冷启动**　登录页已显示、操作控件可用且页面稳定后，开场动画会自动收拢。聊天页的收拢时机和 Esc 跳过操作保持不变。
- **聊天窗口位置记忆**　退出登录后，官方客户端仍会将登录窗口居中。自动居中和手动拖动登录窗口都不会覆盖已保存的聊天位置。重新登录后，拖动聊天窗口仍可更新记忆位置。

- **Signed-out startup.** The opening animation closes automatically once the sign-in page is visible, its controls are usable, and the layout is stable. Chat startup timing and the Esc shortcut are unchanged.
- **Chat window position.** The official client still centers the sign-in window after sign-out. Neither automatic centering nor dragging the sign-in window overwrites the saved chat position. Dragging the chat window after signing back in updates it as usual.

## v1.1.2

- 升级到 v1.1.2 使用普通更新公告，由用户决定何时安装。v1.1.1 及更早版本不会因本次改动被强制升级。
- v1.1.2 自带强制更新能力。只有有效且通过验签的紧急公告明确要求限制并命中当前版本，才会暂停指定的互动场景或启动增强。官方 ChatGPT 仍可从开始菜单打开。
- 已有有效限制时，启动前显示更新提示。动画未结束或未看到系统通知时，仍可通过 `修改图片配置.bat` 打开更新中心，重新检查或手动下载。安装前仍需确认。
- 离线缓存限制从上次成功确认紧急公告起最多持续 6 小时。断网重启可能仍受限。公告复查连接失败、验签失败、公告到期、有效撤销或升级后不再命中均可解除限制。仅 ZIP 下载失败时可重试，限制可能继续有效。

### English

- v1.1.2 is offered through an ordinary update notice. You choose when to install it. This change cannot force v1.1.1 or earlier versions to upgrade.
- v1.1.2 supports mandatory updates. A valid signed emergency notice must explicitly restrict the installed version to pause specified interactive scenes or startup enhancements. The official ChatGPT app remains accessible from Windows Start.
- A valid cached restriction triggers a prompt before playback. Run `修改图片配置.bat` to open Update Center even during playback or if you miss the notification. Recheck or download manually. Installation requires confirmation.
- Cached restrictions can persist offline for up to 6 hours from the last successful confirmation. Restarting offline can leave the pause in place. A failed notice recheck or signature check, expiration, verified withdrawal or an upgrade outside the affected range lifts the pause. A failed ZIP transfer alone may leave it in effect. You can retry.

## v1.1.1

- 修复 v1.1.0 在 ChatGPT 和 Skydive 共用 `ChatGPT.exe` 时可能误选 `!Skydive`、导致启动报错「Skydive is disabled.」的问题。
- 仅使用官方应用清单中唯一的主入口 `App`。若入口缺失、重复或未通过校验，会提示并停止。
- 原地更新后，重新核对旧记录对应的官方包、可执行文件路径和签名。确认匹配时自动将 `!Skydive` 更正为 `!App`，保留素材、设置和快捷方式备份。
- 修复从解压目录打开设置后，导入工坊场景时误报素材丢失的问题。配置脚本会提示正确的安装目录，工坊会在导入前检查场景组件。缺少组件时仍可导入视频。

### English

- Fixed a v1.1.0 launch failure that could show “Skydive is disabled.” when ChatGPT and Skydive shared `ChatGPT.exe` and the launcher selected `!Skydive`.
- Select only the unique main entry `App` in the official manifest. Show an error and stop if the entry is missing, ambiguous or fails verification.
- After an in-place update, correct an old `!Skydive` target to `!App` once the official package, executable path and signature are verified. Preserve media, settings and shortcut backups.
- Fixed a misleading missing-file error when importing Workshop scenes from an unprepared copy. The settings script directs users to the installed folder. The Workshop browser checks scene components before import and keeps videos available.

## v1.1.0

- 首次运行 `安装.bat` 时可接受推荐位置或自选上层目录。安装器校验副本后在 `ZL-Prelude\app` 准备本机资源。位置不支持一键更新时会提示改选位置或在可用时选择手动更新。
- 找不到 Wallpaper Engine 时可按回车跳过。图标和启动页面校验通过后，图片和视频即可使用。以后可从已安装的 `ZL-Prelude\app` 再次运行 `安装.bat` 补齐互动场景组件。
- 设置页「更新中心」可打开已校验的下载暂存目录。
- 安装未完成后重试，先在线复核公告和附件，再校验本次安装的暂存包。匹配时复用下载内容，安装仍需重新确认。

### English

- On first setup, `安装.bat` offers a recommended location or a parent folder of your choice. Setup verifies the copy and prepares local resources in `ZL-Prelude\app`. If in-place updates are unavailable, choose another location or select manual updates when offered.
- If Wallpaper Engine is missing, press Enter to skip it. Pictures and videos are available once the icon and startup page pass validation. Later, run `安装.bat` from the installed `ZL-Prelude\app` to add interactive scene components.
- Update Center in settings opens the verified download staging folder.
- After an incomplete installation, retrying checks the announcement and release asset online and verifies the local package for this installation. Matching downloads are reused. You must confirm installation again.

[简体中文](README.md) · [English](README.en.md)

