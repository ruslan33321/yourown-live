# <img src="./build/icon.png" width="38" height="38" alt="YourOwn Live" align="absmiddle" /> YourOwn Live

> **打造属于你自己的跨平台直播观看平台** —— 自由订阅爱看的主播，还能**左屏看直播、右屏刷抖音 / B站 / 小红书**，告别各平台繁杂页面、贴片弹窗与 P2P 偷跑带宽，回归**纯净流、无广告、超低延迟**的一站式桌面摸鱼看播体验。

[![Release](https://img.shields.io/github/v/release/Gyf0402/yourown-live?style=flat-square&color=ff6a3d&label=Release)](https://github.com/Gyf0402/yourown-live/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Gyf0402/yourown-live/total?style=flat-square&color=2ea44f&label=Downloads)](https://github.com/Gyf0402/yourown-live/releases)
![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?style=flat-square)
![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon-555?style=flat-square)
![Electron](https://img.shields.io/badge/Electron-45-47848F?style=flat-square)
![Rust](https://img.shields.io/badge/Rust-N--API-DEA584?style=flat-square)
![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-248a3d?style=flat-square)

<br />

![YourOwn Live v0.1.14 实机演示：单屏 → 左屏看直播右屏刷B站 → 主副三屏拖拽调比例 → 四分屏同看 → 浅色/暗色一键切换](./docs/screenshots/demo-preview.gif)

<sub>🎬 <b>v0.1.14 实机演示</b>：纯净直连看直播 · 一键切「左屏看直播 + 右屏刷 B站」 · 主副三屏拖动中缝调比例 · 四分屏同看弹幕不卡 · 浅色 / 暗色观影一键切换</sub>

---

## ✨ 为什么做 YourOwn Live？

看直播本来是一件很轻松的事，但你是不是也遇到过这些烦恼：

- 喜欢的主播分散在**虎牙、斗鱼、B站、抖音、小红书**，每天要在几个 App 和浏览器标签页之间来回切；
- 打开一个直播间，满屏都是**开屏贴片广告、礼物特效、PK 横幅、抽奖弹窗、下载引导**，甚至后台还在偷偷跑 P2P 上传；
- 想同时看主舞台比赛 + 二路解说，浏览器开多个窗口不仅占内存，还容易卡顿和串音；
- 等开播、中场休息或看慢节奏直播时，想**一边看直播、一边刷抖音短视频 / B站 / 小红书**，来回切窗口不仅麻烦，声音还会打架。

**YourOwn Live** 把决定权交还给你：**只放你爱看的主播、只留最纯净的直播画面和弹幕，还能同屏一边刷抖音一边看直播**（独立音量与一键独听互不串音），真正打造属于你自己的桌面娱乐台。

---

## 🆕 最新版本 v0.1.21

> **主副导播台分屏布局（0ms 零重连切主屏）+ 斗鱼直连发弹幕 / 点选 +1 / 本人边框 + macOS 全屏体验修复**：上主屏下多小屏一键秒切，多端互动体验再升级。

- 🎛️ **主副导播台布局（1 主屏 + 底部多小屏 0ms 秒切）**：新增 `stage` 导播台模式（默认 `1+3`，顶栏胶囊支持 `1+1` ~ `1+3` 动态增减），点击底部小屏仅更新网格定位即可 0ms 无缝切为主屏，`<video>` / `<webview>` 与弹幕/SC 订阅零重连；切屏自动联动静音与独听（严格遵循全局静音），支持 45%–85% 行高拖拽及双击还原默认 74%、窄屏横向滚动主屏 Sticky 固定、缩容自动迁移主屏并原子同步投屏目标（#14，感谢 `@zhexin233-ui`）。
- 💬 **斗鱼直连发弹幕、弹幕点选 `+1` 与本人边框高亮**：斗鱼直连复用应用内登录状态，支持悬浮输入框与迷你聊天流发弹幕并兼容长短房间号跳转；斗鱼与 B站滚屏/聊天流均支持点选弹幕后一键 **+1** 跟发；按平台 UID 识别本人弹幕并显示浅紫色边框高亮（#12，感谢 `@zhexin233-ui`）。
- 🍎 **macOS 窗口全屏与视频全屏兼容修复**：主进程区分窗口全屏发起方，在 macOS 系统窗口全屏下进入并退出视频全屏（按钮或 `Esc`）不再误关闭窗口全屏，并妥善衔接快速切换动画（#13，感谢 `@zhexin233-ui`）。

> 📊 **压测结果**（`2×2` 四路直播同开 + 8,000 条弹幕 IPC 风暴 + 440 次界面操作）：**0 次长任务**、帧间隔 **P99 8.5 ms**、全程无内存泄漏。
>
> 历次版本说明见 [Releases 页面](https://github.com/Gyf0402/yourown-live/releases)。

---

## 📸 实机预览

> 以下截图均为 v0.1.14 新界面实机截取（游客模式、未登录任何平台）。

**四分屏同看 · B站 / 斗鱼 / 虎牙赛事与主播同屏直连，实时开播状态与多行分组标签**
![四分屏同看](./docs/screenshots/quad-dark.png)

**边看边刷 · 左屏纯净直连看直播，右屏直接刷 B站 / 抖音（迷你浏览器顶栏 + 自适应缩放）**
![左屏看直播右屏刷B站](./docs/screenshots/watch-and-scroll.png)

<table>
  <tr>
    <td width="50%" valign="top">
      <b>浅色主题 · 主副三屏（中缝可拖拽调比例）</b><br />
      <img src="./docs/screenshots/light-split.png" alt="浅色主副三屏" />
    </td>
    <td width="50%" valign="top">
      <b>暗色观影 · 单屏沉浸 + 弹幕样式面板</b><br />
      <img src="./docs/screenshots/dark-cinema.png" alt="暗色单屏与弹幕设置" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>迷你聊天流 · 小分屏也能看清弹幕</b><br />
      <img src="./docs/screenshots/danmaku-chat.png" alt="迷你聊天流弹幕模式" />
    </td>
    <td width="50%" valign="top">
      <b>设置中心 · 硬解检测与实时连接诊断</b><br />
      <img src="./docs/screenshots/settings-diagnostics.png" alt="连接诊断面板" />
    </td>
  </tr>
</table>

---

## 🚀 核心亮点

### 1. 纯净流直连 · 真正无广告
- **五平台极速直连拉流**：支持 **虎牙 / 斗鱼 / B站 / 抖音 / 小红书** 原生 FLV / HLS / fMP4 低延迟直连播放，无贴片广告、无推广弹窗、无礼物特效遮挡、无后台 P2P 偷跑（小红书语音连麦房自动切换高清头像电台舞台，进直播广场选房可顶栏一键切直连或收藏）。
- **自动最高画质与线路容灾**：支持进房自动切最高画质（最高支持 **2K / 4K / 原画 / 蓝光**，登录对应平台可解锁更高码率），可随时手动切换清晰度与 CDN 线路；单条线路波动时自动平滑重连并轮换备用 CDN。
- **虎牙电脑版画质**：读取网页版清晰度列表，支持的设备优先使用平台提供的 H.265 画质流；不支持或解码失败时自动使用 H.264。清晰度名称沿用平台，实际码率随编码格式而变化。
- **网页净化模式兜底**：一键切换「直连 / 网页」模式（需要发弹幕或看录播时切回网页），网页模式下同样内置广告/P2P 域名拦截与元素净化。

### 2. 打造你的专属主播库
- **粘贴即看，智能识别**：直接粘贴直播间链接、房间号（如 `hy:660000`）、甚至抖音 / 小红书 App 分享口令与 `v.douyin.com` / `xhslink.com` / `b23.tv` 短链，自动解析、自动去重、自动拉取真实主播名（小红书同主播跨场次换房号自动合并更新）。
- **实时开播 & 双排序模式**：自动轮询所有收藏主播的开播/轮播/未开播状态，支持「**开播序**」与「**自定义拖拽排序**」一键切换，并支持「仅看开播」快速筛选。
- **自动分区归类 & 自由分组**：添加主播默认按直播分区自动归类，分组标签多行完整展示；预置与自定义分组均支持双击重命名、删除前二次确认与一键恢复；确认时会显示受影响的主播数量，避免误删；支持主播改备注、置顶以及收藏列表 JSON 一键导出与去重导入。
- **主播陪伴时长统计看板**：多屏同看自动统计自然陪伴时长、并发流累计时长与有声主听时长，提供多周期趋势、24 小时时段分布与主播陪伴排行，支持未收藏主播回看/补收藏及统计数据 JSON 备份导入导出。

### 3. 边看直播边刷抖音 · 自由网页同屏
- **左屏看直播，右屏刷抖音**：在双屏 / 三屏 / 四屏下，一侧纯净直连看虎牙 / 斗鱼 / B站 / 抖音直播，另一侧直接刷 **抖音短视频、B站、小红书、微博** 或任意网页；空窗格内置「边看边刷」快捷入口，点一下即刻开刷，搭配每屏独立静音与「一键独听（快捷键 `1`~`4`）」，看直播刷视频声音互不打架。
- **任意网址即收藏**：左侧平台胶囊支持「网页」模式，粘贴抖音 / B站 / 小红书 / 微博等**任意网址**（裸域名 `douyin.com`、`b23.tv` / `v.douyin.com` 短链均可识别）自动加入网页收藏并归入「网页」分组；而 `live.bilibili.com/房间号`、`live.douyin.com/房间号` 与虎牙 / 斗鱼链接依然走**纯净直连直播**，两类收藏共用备注、置顶、拖拽排序与 JSON 备份。
- **登录态与站内交互完整保留**：网页窗格复用应用内的 Cookie 分区，抖音 / B站登录一次即可同步关注与个性推荐流；不注入直播净化脚本，刷推荐流、评论区、搜索、点赞全部原生可用。
- **迷你浏览器顶栏 & 独立分屏适配**：内置后退 / 前进 / 刷新、可编辑地址栏（网址或关键词直达搜索）、一键系统浏览器打开；每个网页窗格独立隔离缩放，随分屏宽度**自适应缩放**（65%–100%，也可手动 35%–150% 微调），支持**桌面 / 手机版一键切换**，窄分屏刷抖音、B站、微博同样清晰不裁切。

### 4. 灵活多屏同看 & 丝滑交互
- **5 种分屏布局**：单屏 (`1×1`)、左右双屏 (`1×2`)、上下双屏 (`2×1`)、主副三屏 (`1+2`)、四分屏 (`2×2`) 自由切换。
- **拖拽调比例 & 临时单屏放大**：拖动分屏中缝即可自由调整主副屏占比（双击还原），双击标题栏或点击放大按钮即可临时全舞台看某一路（其余分屏不断流，按 `Esc` 瞬间恢复）。
- **独立音频控制**：每路分屏独立记忆音量，支持**滚轮调音量**、一键**独听**（自动静音其余分屏）与全局一键静音。
- **实用看播小工具**：悬浮毛玻璃控制栏（全屏静止自动隐藏）、画面等比完整 / 铺满去黑边切换、一键截图复制到剪贴板、窗口置顶、浅色 / 暗色观影 / 跟随系统三态外观。

### 5. 高性能原生弹幕 & 直连发弹幕
- **高 DPI `<canvas>` 离屏缓存弹幕引擎**：直连四平台官方 WebSocket 弹幕流（B 站自动复用已登录 Cookie），LRU 弹幕精灵缓存 + 离屏纹理池即时回收显存，`O(1)` 分屏槽位分发，主屏 / 副屏分级帧率，不可见自动休眠，四屏同开依然流畅省资源。
- **刷屏不卡其他分屏**：主进程按字节特征预筛无关消息，每路分屏独立有界队列，赛事大房间弹幕爆发时其余分屏照常流畅。
- **双呈现模式**：支持传统**滚屏弹幕**与适合小分屏的**迷你聊天流**，自定义显示区域（1/3 屏 / 半屏 / 全屏）、不透明度、字号、滚动速度以及关键词/正则屏蔽（如 `/抽奖|口令/`）。
- **直连模式直接发弹幕**：登录斗鱼或 B 站后，可从聊天流底栏发送，或在滚屏及全屏下按 `Enter` 打开悬浮输入框。其他平台可通过发送入口切到网页模式。
- **弹幕 +1**：在滚屏或迷你聊天流里点选一条消息，再点浮窗中的 `+1`，即可把这条弹幕的正文发到当前直播间。

### 6. 客厅电视大屏投屏 & 手机扫码遥控
- **免装 App 五平台纯净上屏**：主进程内置默认关闭、按需绑定的局域网流媒体代理网关与弹幕桥接服务，解决五大平台防盗链请求头校验、短效链接续签与虎牙 HEVC Annex-B 流兼容问题；电视自带浏览器输入局域网短地址并完成 6 位码配对即可享受无广告大屏直播与原生弹幕同屏。
- **手机扫码当沙发遥控器**：一次性口令扫码即连，支持切槽位、切收藏主播、切清晰度与 CDN 线路、调音量与弹幕字号倍率；搭配「电视出画后本机自动省流挂起」与主进程单一写入者统计，电脑最小化或按老板键静音隐藏后大屏依然稳定续播与计时。

### 7. 摸鱼节能与稳定性细节
- **无感省流休眠**：单屏放大/全屏遮挡/老板键隐藏下的静音画面（8 秒宽限后）与手动暂停超 10 秒的画面（保留静帧不黑屏）自动断开后台拉流，大幅节省带宽、内存与 GPU 解码占用，恢复即刻续播；窗口最小化或隐藏时同步暂停弹幕解析与渲染唤醒，后台几乎零开销。
- **全局老板键 & 系统托盘**：默认按 `Alt+X`（macOS 为 `Option+X`）一键静音并隐藏窗口，快捷键可自定义，系统托盘支持快速唤出与静音控制。
- **原子持久化 & 连接诊断**：自动记忆窗口位置/尺寸与偏好设置；内置设置中心提供 H.264 / HEVC / AV1 硬解检测与实时抓流/弹幕连接诊断日志。

---

## ⌨️ 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `1` ~ `4` | 切换对应分屏「独听」（自动静音其余画面） |
| `M` | 静音 / 取消静音当前焦点分屏 |
| `R` | 刷新当前焦点分屏直播流 |
| `Tab` | 在可见分屏间循环切换焦点 |
| 单击画面 | 选中当前分屏，不改变播放状态 |
| `Space` / 底栏播放按钮 | 暂停 / 继续当前主焦点直连分屏（仅暂停时显示画面中央继续播放图标，播放时画面零遮挡；暂停超 10 秒自动断流省带宽，恢复自动追帧） |
| `Enter` | 直连模式下打开悬浮弹幕输入框（斗鱼、B 站支持直接发送） |
| `F` / 双击画面 | 播放器全屏 / 退出全屏 |
| 鼠标滚轮 / `↑` `↓` | 微调当前直连分屏音量（5% 步进） |
| `Esc` | 退出全屏 / 还原临时放大分屏 / 关闭弹窗 |
| `Alt+X` / macOS `⌥X` | 全局老板键（一键静音并隐藏窗口，可在设置中修改） |
| macOS `⌘W` / `⌘Q` | 隐藏主窗口 / 保存数据并退出应用 |

---

## 📦 下载安装（Windows）

前往 [Releases 页面](https://github.com/Gyf0402/yourown-live/releases) 直接下载最新打包版本，无需本地安装 Node / 编译：

- **`YourOwn-Live-*-win-x64-Setup.exe`**：Windows 安装版（支持自定义目录与桌面快捷方式）
- **`YourOwn-Live-*-win-x64-Portable.zip`**：Windows 绿色免安装版（解压后双击 `YourOwn Live.exe` 即可运行）

> 🔄 **内置检查更新 & 无损升级**：客户端启动后会自动静默检查新版本，也可在「设置中心 → 检查更新」手动检测并在应用内一键下载安装；收藏主播、分组、设置与五平台登录态均独立存储在 `%APPDATA%\yourown-live\`，覆盖安装或解压替换均不会丢失数据。

---

## 📦 下载安装（macOS Apple Silicon）

前往 [Releases 页面](https://github.com/Gyf0402/yourown-live/releases) 直接下载 **`YourOwn-Live-*-mac-arm64.dmg`**（开发分支最新预览包也可在 [Build macOS arm64](https://github.com/Gyf0402/yourown-live/actions/workflows/build-macos.yml) 的成功构建产物中下载），打开 DMG 后将应用拖入「应用程序」即可。安装包目前使用临时签名，尚无 Developer ID 签名或公证，首次打开若被 Gatekeeper 拦截，请先确认下载来源，再按 macOS「系统设置 → 隐私与安全性」中的提示点击「仍要打开」。

点击红色窗口按钮或按 `⌘W` 会隐藏主窗口。点击 Dock 图标，或从菜单栏中 YourOwn Live 的图标菜单选择「显示 YourOwn Live 主窗口」，即可重新打开。按 `⌘Q` 或从菜单栏图标菜单退出时，应用会先保存数据。设置中心和应用菜单的更新入口会打开 [GitHub Releases](https://github.com/Gyf0402/yourown-live/releases)。

---

## 🛠️ 从源码运行与打包

### 环境要求
- Node.js >= 20
- pnpm >= 9
- Windows 10 / 11，或 Apple Silicon Mac
- macOS 打包使用 arm64 版 Node.js 22.13+、pnpm 11、Rust / Cargo 和 Xcode 命令行工具（`xcode-select --install`）

### 安装与运行

```bash
# 1. 克隆仓库
git clone https://github.com/Gyf0402/yourown-live.git
cd yourown-live

# 2. 安装依赖
pnpm install

# 3. 开发模式运行（Vite 热重载 + Electron）
pnpm dev

# 4. 构建并启动
pnpm build
pnpm start
```

Windows 上也可以双击项目根目录的 `启动YourOwnLive.bat` 快速启动。

### 本地打包（macOS）

```bash
pnpm install --frozen-lockfile
pnpm dist:mac
```

`dist:mac` 会重新构建 Rust 原生核心，并在 `release/` 下生成 Apple Silicon DMG。如果只需要从源码运行，先执行 `pnpm build:rust`，再运行 `pnpm dev` 或 `pnpm start`。

---

## 🧩 技术栈

- **桌面端框架**：Electron 45 + **Rust `napi-rs` 原生核心 (`livehub-core`)**（硬件解码 + MediaFoundation HEVC 支持 + `node:vm` 零进程斗鱼签名 + 纯算法抖音 `a_bogus` 签名 + 系统托盘）
- **前端界面**：React 19 + TypeScript + Vite 6 + Lucide Icons（模块化 CSS 设计令牌体系，GPU 合成动效）
- **流媒体解码**：`mpegts.js`（Worker 低延迟 HTTP-FLV + 虎牙 HEVC Annex-B 重封装）+ `hls.js`（HLS 容灾回退）
- **原生弹幕协议**：Rust N-API 二进制编解码（斗鱼 STT / B站 WBI+Brotli / 虎牙 Tars+Zlib / 抖音 Protobuf+Gzip，含 Node.js 自动回退）+ 高 DPI Canvas 渲染

---

## 🤝 贡献者与社区支持

感谢所有为 **YourOwn Live** 提交代码、测试与反馈的贡献者：

[![Contributors](https://contrib.rocks/image?repo=Gyf0402/yourown-live)](https://github.com/Gyf0402/yourown-live/graphs/contributors)

- **[@zhexin233-ui](https://github.com/zhexin233-ui)**（[@zhexin233](https://github.com/zhexin233)）— Apple Silicon Mac 原生运行适配与 DMG 打包工作流（[#9](https://github.com/Gyf0402/yourown-live/pull/9)）
- **[@XZX317568](https://github.com/XZX317568)** — 虎牙网页版 HEVC 画质对齐、Annex-B FLV 重封装与播放器交互优化（[#4](https://github.com/Gyf0402/yourown-live/pull/4)、[#5](https://github.com/Gyf0402/yourown-live/pull/5)、[#7](https://github.com/Gyf0402/yourown-live/pull/7)）
- **[LINUX DO](https://linux.do)** — 新的理想型社区（真诚、友善、团结、专业，感谢各位佬友的支持与建议）

---

## 📄 免责声明

本项目仅供个人学习、技术研究与本地纯净看播使用，不存储、不分发任何直播音视频内容，所有直播流与弹幕均直接来自对应官方平台接口。请遵守各直播平台用户协议与相关法律法规。

## 📜 License

本项目基于 [MIT License](./LICENSE) 开源，欢迎 Star、Issue 与 PR！
