<a id="top"></a>
<p align="center">
  <img src="./docs/screenshots/overview.jpg" width="100%" alt="YourOwn Live · 五个平台，一个收藏夹。戴着耳机的小猫举起了爪子。" />
</p>

<p align="center">
  <a href="https://github.com/Gyf0402/yourown-live/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/Gyf0402/yourown-live?style=flat-square&amp;color=ff6a3d&amp;label=Release" /></a>
  <a href="https://github.com/Gyf0402/yourown-live/releases"><img alt="累计下载量" src="https://img.shields.io/github/downloads/Gyf0402/yourown-live/total?style=flat-square&amp;color=2ea44f&amp;label=Downloads" /></a>
  <a href="#download"><img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0078D6?style=flat-square" /></a>
  <a href="#download"><img alt="macOS Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-555?style=flat-square&amp;logo=apple&amp;logoColor=white" /></a>
  <a href="./LICENSE"><img alt="MIT 开源许可" src="https://img.shields.io/badge/License-MIT-248a3d?style=flat-square" /></a>
  <br />
  <a href="#dev"><img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&amp;logo=electron&amp;logoColor=white" /></a>
  <a href="#dev"><img alt="Rust N-API" src="https://img.shields.io/badge/Rust-N--API-DEA584?style=flat-square&amp;logo=rust&amp;logoColor=white" /></a>
  <a href="#dev"><img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&amp;logo=react&amp;logoColor=61DAFB" /></a>
  <a href="#dev"><img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" /></a>
  <a href="#dev"><img alt="Vite 6" src="https://img.shields.io/badge/Vite-6-8066E9?style=flat-square&amp;logo=vite&amp;logoColor=FFDB55" /></a>
</p>

<p align="center">
  <b>虎牙 · 斗鱼 · B 站 · 抖音 · 小红书</b><br />
  四路同看，一键独听。左边追比赛，右边刷视频。
</p>

<p align="center">
  <a href="https://github.com/Gyf0402/yourown-live/releases/latest"><b>⬇ 下载最新版</b></a> · <a href="#download">安装指南</a> · <a href="#gallery">实机图集</a> · <a href="#cast">平板与投屏</a> · <a href="#keys">快捷键</a>
</p>

![YourOwn Live 桌面实录，从四分屏切到导播台，点选副屏切换比赛，再切换浅色与暗色主题](./docs/screenshots/demo-preview.gif)

<p align="center"><sub>🎬 9 秒实录 · 四分屏 → 导播台 → 切主屏 · <a href="./docs/screenshots/quad-dark.png">查看高清原图</a></sub></p>

<a id="download"></a>

## 📦 下载与安装

YourOwn Live 是一款开源桌面直播播放器。打开 [Releases](https://github.com/Gyf0402/yourown-live/releases/latest)，在 **Assets** 里按系统选安装包。

| 系统 | 文件名后缀 | 打开方式 |
| --- | --- | --- |
| Windows 10 / 11 · x64 | `-win-x64-Setup.exe` | 双击安装，可自选目录 |
| Windows x64 · 免安装 | `-win-x64-Portable.zip` | 解压后运行 `YourOwn Live.exe` |
| macOS · Apple Silicon | `-mac-arm64.dmg` | 拖入「应用程序」 |

<details>
<summary>🆕 v0.1.23 更新了什么？</summary>

- **桌面小窗模式（悬浮画中画）**。点顶栏或画面上的小窗按钮，或按 `P` 将当前画面缩成置顶小窗（默认 `480×270`，可自由缩放、拖拽与切换已打开的分屏，目标直播间不断流）。小窗内的音量与静音不影响正常模式，两套窗口尺寸分别记忆，按 `Esc` 或 `P` 一键还原。
- **Pad 平板看播工作台**。在局域网大屏服务中扫「Pad 平板工作台」二维码，平板浏览器与电脑共用主播库，支持最多三路同看、切主屏、独听、弹幕/醒目留言与触控锁，和客厅电视投屏互不干扰（#16，感谢 `@zhexin233-ui`）。
- **修复 TUN Fake-IP 代理下无法检测开播**。兼容 Clash / Mihomo / sing-box 等 TUN 模式下的 `198.18.0.0/15` Fake-IP DNS 解析，同时保留本地私网、回环与 IP 字面量安全防护。

[完整更新记录](https://github.com/Gyf0402/yourown-live/releases)

</details>

<details>
<summary>🔧 macOS 首次打开、窗口操作与 Windows 更新</summary>

macOS 安装包使用临时签名，尚未经过 Apple 公证。首次打开若被拦截，请先核实下载来源，再按「系统设置 → 隐私与安全性」中的提示操作。

点击红色窗口按钮或按 `⌘W` 隐藏主窗口，点击 Dock 图标重新打开，按 `⌘Q` 保存并退出。应用菜单中的更新入口会打开 [Releases](https://github.com/Gyf0402/yourown-live/releases)。

Windows 版启动后会检查更新，也可在设置中心手动检查。收藏、分组、偏好和登录状态保存在 `%APPDATA%\yourown-live\`，与安装目录分开。

</details>

## ✨ 第一次用？试试比赛配二路解说

1. **收藏两个直播间。** 把链接粘贴到左上角，点击 `+`。也可以输入 `hy:660000` 这样的房间号，或粘贴抖音、小红书的分享口令。
2. **把解说拖到右边。** 选「左右双屏」，点主播名打开比赛，再把解说主播拖进右侧。按 `1` 听左边，按 `2` 听右边，再按一次同一个键取消独听。
3. **对齐画面和解说。** 如果解说早了 5 秒，点一下解说画面，按 `D`，输入 `5` 并确定。下次进这个直播间，设置还在。

<details>
<summary>⏱️ 看看延迟按钮在哪儿</summary>

![在直连直播间的顶部工具栏，点延迟或按 D，输入额外延迟秒数](./docs/screenshots/playback-delay.jpg)

</details>

<a id="gallery"></a>

## 📸 实机图集

### 一边看比赛，一边刷 B 站

中场休息时，在右侧空白分屏点「边看边刷」，打开 B 站找上局集锦。切成手机版，窄窗口也能看清列表。把网页静音，下一局开打就能听见解说。

![左边直连虎牙王者荣耀赛事，右边用手机版 B 站找 KPL 精彩集锦](./docs/screenshots/watch-and-scroll.png)

### 哪场打起来了，点一下就换到主屏

选「导播台」，用顶栏的 `−` 和 `+` 在下方留 1～3 个小窗。点中一个小窗，它就会和主画面交换位置，原来的主画面自动静音。拖动分隔线可以调整比例。

![浅色导播台实机图，主屏看王者荣耀，下方同时打开猫咪、英雄联盟和游戏直播](./docs/screenshots/stage-layout.jpg)

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/light-split.png"><img src="./docs/screenshots/light-split.png" alt="浅色主副三屏，主画面在左，两个副屏在右" /></a><br />
      <b>☀️ 主副三屏</b> · 左边放大，右边上下排
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/quad-dark.png"><img src="./docs/screenshots/quad-dark.png" alt="暗色四分屏，同时播放 B 站、斗鱼和虎牙的直播" /></a><br />
      <b>🌙 四分屏</b> · 四路同看，一键独听
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/dark-cinema.png"><img src="./docs/screenshots/dark-cinema.png" alt="滚屏弹幕设置，可以调整区域、透明度、字号、速度和关键词" /></a><br />
      <b>💬 滚屏弹幕</b> · 留出下半屏看比赛
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/danmaku-chat.png"><img src="./docs/screenshots/danmaku-chat.png" alt="迷你聊天流集中显示在画面左下角" /></a><br />
      <b>🗨️ 迷你聊天流</b> · 消息收在画面一角
    </td>
  </tr>
</table>

<sub>点击图片可看原图。桌面截图和动图均采自当前主分支的游客模式，两张弹幕图使用本地示例消息。</sub>

<a id="cast"></a>

## 📡 平板看直播，手机遥控电视

你可以把比赛投到客厅电视上，再拿平板看另一个直播间。**平板上换台，电视上的比赛照常播。**

![平板工作台的导播 1+2 布局与手机遥控器。平板主屏在看王者荣耀，手机控制电视上的英雄联盟赛事](./docs/screenshots/pad-and-remote.jpg)

点击电脑顶栏的电视图标，**开启局域网大屏服务**。让设备连到同一局域网，保持电脑端运行，其他设备用浏览器就能接入。

| 设备 | 怎么连接 | 可以做什么 |
| --- | --- | --- |
| 📺 [电视](./docs/screenshots/tv-view.jpg) | 用电视或盒子的浏览器输入短地址，在电脑上核对 6 位码并允许接入 | 投送一路直连直播，电视上也能看弹幕 |
| 📱 手机 | 扫「手机遥控器」二维码 | 换主播、选画质、切线路，调节音量和电视弹幕字号 |
| 📲 [平板](./docs/screenshots/pad-library.jpg) | 扫「Pad 平板工作台」二维码 | 和电脑共用主播库。最多三路同看，可切主屏、独听、锁定触控 |

<sub>多设备截图在本机配对测试中录制，使用本次桌面端实录片段回放。实际播放能力取决于设备浏览器和解码支持。</sub>

## 🧰 看播小工具

| 想做什么 | 在哪里操作 |
| --- | --- |
| 🪟 悬浮小窗边工作边看 | 点顶栏或分屏上的小窗按钮，或按 `P` 进入置顶小窗；可拖拽缩放、切换分屏、独立调音，目标流零重连，按 `Esc` 还原 |
| ⭐ 只看正在播的主播 | 点侧栏「开播」隐藏未开播的主播。可按开播、常看或自定义顺序排列。双击改备注，拖动调整顺序，常看的可以置顶 |
| 🖥️ 只留画面和弹幕 | 选择直连模式。需要平台网页里的互动功能时，切回网页模式 |
| 🎚️ 调整清晰度和线路 | 鼠标移到画面上方，按直播间提供的选项切换。部分高画质需要登录对应平台 |
| 💬 发弹幕、跟发 +1 | 斗鱼和 B 站登录后，直连模式按 `Enter` 发送。也可以点选一条弹幕，再点 `+1` |
| 📌 给醒目留言挪个位置 | 拖动 SC 按钮，点旁边的锁固定。每个分屏单独记忆位置 |
| 💤 暂时离开 | 手动暂停超过 10 秒后，直连播放器保留静帧并停止拉流。恢复时重新连接 |
| 📦 换电脑 | 在设置中心导出主播库，在观看统计里单独导出记录，再到新电脑导入 |

<details>
<summary>📊 同时看四路一小时，观看统计怎么算？</summary>

四个不同的直播间同时播放一小时，**真实陪伴记 1 小时，各路观看总时长合计 4 小时**。点顶栏的柱状图图标，还能看常听的主播、各平台占比和最近的看播时段。

![主播陪伴报告示例，显示各路观看总时长、真实陪伴、每日趋势和主播排行](./docs/screenshots/watch-stats.jpg)

<sub>图中使用本地生成的统计样本。</sub>

</details>

<details>
<summary>🩺 直播卡顿或黑屏时，怎么查看连接诊断？</summary>

在「设置中心 → 连接诊断」查看本机解码能力、最近的抓流和弹幕连接记录。可以先试另一条线路或降低清晰度，再对照日志排查。反馈问题时请隐去个人信息和带凭据的链接。

![设置中心中的连接诊断，含解码能力和连接记录](./docs/screenshots/settings-diagnostics.png)

</details>

<a id="keys"></a>

## ⌨️ 常用快捷键

| 按键 | 操作 |
| --- | --- |
| <kbd>1</kbd> ～ <kbd>4</kbd> | 独听对应分屏，再按一次取消 |
| <kbd>M</kbd> / <kbd>R</kbd> | 静音或恢复声音 / 刷新当前分屏 |
| <kbd>Space</kbd> | 暂停或继续当前直连画面 |
| <kbd>D</kbd> | 调整当前直播间的播放延迟 |
| <kbd>Enter</kbd> | 在支持的直播间打开弹幕输入框 |
| <kbd>P</kbd> | 进入或退出桌面小窗模式 |
| <kbd>F</kbd> / 双击画面 | 进入或退出播放器全屏 |
| <kbd>Tab</kbd> | 在普通分屏布局中切换焦点 |
| <kbd>↑</kbd> <kbd>↓</kbd> / 滚轮 | 调整当前直连画面的音量 |
| <kbd>Esc</kbd> | 退出小窗、退出全屏、还原临时放大或关闭弹窗 |
| <kbd>Alt</kbd> + <kbd>X</kbd> / Mac <kbd>⌥</kbd> + <kbd>X</kbd> | 一键静音并隐藏窗口，可在设置中心改键 |

<a id="dev"></a>

## 🛠️ 从源码运行

桌面端采用 **Electron、React 和 TypeScript**，Vite 同时构建桌面、电视、平板和手机四个入口。播放器使用 mpegts.js 和 hls.js，弹幕由 Canvas 绘制。Rust 原生模块 `livehub-core` 通过 napi-rs 提供协议编解码和解压能力。

建议使用 Node.js 22.13+ 和 pnpm 11。仓库包含 Windows x64 预编译模块。Apple Silicon Mac 还需要 Rust、Cargo 和 Xcode 命令行工具。

```bash
git clone https://github.com/Gyf0402/yourown-live.git
cd yourown-live
pnpm install --frozen-lockfile
```

首次在 Mac 运行或修改 Rust 代码后，先执行 `pnpm build:rust`。之后用 `pnpm dev` 启动开发模式。Windows 也可以双击根目录的 `启动YourOwnLive.bat`。

<details>
<summary>构建、测试与打包命令</summary>

| 命令 | 用途 |
| --- | --- |
| `pnpm build:rust` | 从源码编译并同步本机的 Rust 模块 |
| `pnpm build` | 构建前端和 Electron 主进程，同步原生模块 |
| `pnpm start` | 构建并启动桌面客户端 |
| `pnpm test` | 运行 Node.js 测试 |
| `pnpm dist:win` | 在 Windows 生成 x64 安装版和免安装包 |
| `pnpm dist:mac` | 在 Apple Silicon Mac 生成 arm64 DMG |

安装包输出到 `release/`。也可查看 [macOS 开发版构建](https://github.com/Gyf0402/yourown-live/actions/workflows/build-macos.yml) 和 [正式发布流程](https://github.com/Gyf0402/yourown-live/actions/workflows/release.yml)。

</details>

## 🤝 贡献者与社区

<a href="https://github.com/Gyf0402/yourown-live/graphs/contributors"><img src="https://contrib.rocks/image?repo=Gyf0402/yourown-live" alt="查看所有贡献者" /></a>

感谢每一位提交代码、测试新版本和反馈问题的朋友。

- **[@zhexin233-ui](https://github.com/zhexin233-ui)**（[@zhexin233](https://github.com/zhexin233)）贡献了 Apple Silicon 适配与 DMG 打包、直播间播放延迟和平板工作台（[#9](https://github.com/Gyf0402/yourown-live/pull/9)、[#15](https://github.com/Gyf0402/yourown-live/pull/15)、[#16](https://github.com/Gyf0402/yourown-live/pull/16)）。
- **[@XZX317568](https://github.com/XZX317568)** 改进了虎牙 HEVC 画质、Annex-B FLV 重封装和播放器交互（[#4](https://github.com/Gyf0402/yourown-live/pull/4)、[#5](https://github.com/Gyf0402/yourown-live/pull/5)、[#7](https://github.com/Gyf0402/yourown-live/pull/7)）。
- 感谢 **[LINUX DO](https://linux.do)** 社区的支持与建议。

## 📜 使用说明与许可

本项目采用 [MIT License](./LICENSE) 开源，供个人学习、技术研究和本地看播使用。直播流和弹幕来自对应平台，局域网投屏和平板播放由运行客户端的电脑转发。请遵守各平台用户协议和相关法律法规。

<p align="center">
  <a href="#top"><img src="./src/renderer/assets/app-icon.png" alt="YourOwn Live 原版猫咪图标，点击回到顶部" width="50" height="50" /></a><br />
  <b>祝你看得开心。</b><br />
  <a href="https://github.com/Gyf0402/yourown-live/issues">反馈问题</a> · <a href="https://github.com/Gyf0402/yourown-live/releases">所有版本</a> · <a href="#top">回到顶部 ↑</a>
</p>
