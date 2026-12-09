# 用 Rust + GPUI 重构 YourOwn Live：可行性评估

> 对象：`yourown-live` v0.1.16（`a32c1c9`）。
> 结论先行：**技术上可以，但 GPUI 不是这个项目的合适底座**——不是因为 GPUI 不好，而是这个产品 60% 的复杂度不在「界面怎么画」，而在「四个平台的真实网页怎么装进窗口」。换 UI 框架不解决这个问题，换掉 Electron 才解决，而换掉 Electron 的唯一现实代价是自建 Chromium 宿主层。

## 1. 这个项目到底由什么组成

| 模块 | 规模 | 是否与 Electron 绑定 |
| --- | --- | --- |
| 主进程外壳（窗口/托盘/快捷键/登录窗/IPC） | `main.ts` 2027 行 | **强绑定**：12 处 `BrowserWindow`、32 个 `ipcMain.handle`、Tray/globalShortcut/nativeImage |
| 抓流与协议（四平台直连、签名、FLV/HLS） | `stream-extractor.ts` 2507 行 | 半绑定：依赖 `session.fetch`（带 Cookie）、`webRequest` 注入 Referer、CORS 改写 |
| 弹幕管线（WS 长连、编解码、限流） | `danmaku-manager.ts` 1623 行 | 半绑定：`session.cookies`（31 处）、隐藏签名窗口 `executeJavaScript` |
| 更新器 | `updater.ts` 1301 行 | 轻绑定：可整体搬 Rust |
| Rust 核心（已在跑） | `crates/livehub-core` 1880 行 | 独立：WBI/anticode 签名、斗鱼 STT、弹幕帧编解码 |
| 渲染层 UI | `src/renderer` 11501 行 TSX | 半绑定：`<webview>` 6 处 + `window.livehub` IPC |

关键事实：**真正「属于 Electron」的只有 webview 那一层**。抓流、签名、弹幕编解码、状态持久化都已经在往 Rust 搬（`native-core.ts` 569 行 + 1880 行 Rust）。

## 2. 四条硬约束（决定能不能换框架）

1. **必须跑平台原站页面**：登录页、推荐流、评论区、以及抖音/B站的 JS 签名页，都是带反爬检测的真实网页。换成自绘 UI + 自己写 API，等于持续对抗风控，维护成本不可控。
2. **必须能播放 FLV**：直连模式靠 `mpegts.js`（MSE）。这套东西在 Chromium/WebView2 里能跑，在 macOS 的 WKWebView 里跑不了（没有可用 MSE + FLV 路径）。
3. **必须能改请求头**：CDN 校验 `Referer`/`Origin`，主进程用 `webRequest.onBeforeSendHeaders` 注入；同时把 `file://` 渲染层的跨域响应改成 `Access-Control-Allow-Origin: *`。
4. **四分屏 + 浮层**：弹幕、控制条、礼物特效要压在视频上。这要求 webview **可裁剪、可叠加、可透明**——原生子视图（WKWebView/WebView2）做不到。

第 4 条是分水岭：**系统 webview 是「浮在 UI 上面的一块不透明矩形」**，GPUI 自己画的东西盖不住它。

## 3. 四种方案对比

| 方案 | webview 能力 | 体积 | 工作量 | 主要风险 |
| --- | --- | --- | --- | --- |
| **A. 保持 Electron + 继续 Rust 化** | 现成（Chromium 多 webview、分区 Cookie、请求拦截、CORS 改写全都有） | ~150MB | 每个模块 1-3 周 | 无新增风险；只是没瘦身 |
| **B. Tauri 2 + WebView2（Windows only）** | WebView2 = Chromium 内核，MSE 可用；多 webview 要开 `unstable` 特性 | ~10-20MB | 2-4 人月 | 需自己接 WebView2 COM 做请求头注入 / Cookie 分区 / `executeJavaScript`；`multiwebview` 标注 unstable；直连层要改成 Rust 代理绕 CORS；风控指纹变化 |
| **C. GPUI + CEF（`cef` crate，OSR 离屏渲染）** | 与 Electron 同构：多 browser、ResourceRequestHandler、CookieManager、OSR 合成 | 更大（CEF 运行时 100MB+） | 4-6 人月 | 等于自研一套 webview 宿主：`OnPaint` 上纹理、输入/IME/拖拽/弹窗/下载全要自己接；Chromium 安全更新要手动跟（每 4-8 周一个版本） |
| **D. GPUI + Wry 系统 webview** | 只能「浮在 GPUI 之上」，不可裁剪、不可叠层 | 小 | 2-3 人月 | 第 4 条硬约束直接不成立；macOS 上第 2 条也不成立 |

补充两个事实，说明 D 为什么不能当底座：

- `gpui_ce_components_webview` 整个 crate 只有 **195 行 Rust**、上线以来累计下载 118 次；`gpui-component` 的 webview 还是 feature flag 里的实验特性，且明确写了「WebView 会盖住 GPUI 元素、只支持 macOS/Windows、建议放独立窗口」。
- `gpui` 本身在 crates.io 上是 **0.2.2**（2025-10 发布，此后没有新版本），Zed 自己是走 git 依赖的。对一个单人维护的产品，跟一个 pre-1.0、API 还在动的框架，等于把维护风险从 Electron 换到 GPUI。

## 4. 如果一定要「Rust + 原生 UI」，只有一条路

把产品形态改成**纯直连播放器**：不要网页模式、不要平台登录页、只保留「抓流 + 自绘播放 + 弹幕」。

- UI：GPUI（或 egui/iced）自绘四分屏、弹幕、看板，完全不需要 webview；
- 播放：Rust 侧解码（`ffmpeg-next` / `openh264` / `rav1e`）+ `wgpu` 上屏 + `cpal` 出音频，替掉 `mpegts.js`/`hls.js`；
- 抓流：现有的 `stream-extractor` 逻辑搬 Rust，签名用 `livehub-core` 已有的（WBI/anticode 已实现）；
- 登录：改成手动粘贴 Cookie 或扫码授权 API（会显著降低可用性）。

这条路技术上最干净、包体最小、安全面最好，但**代价是产品定位变了**：从「四平台原生网页套壳」变成「多平台直播聚合播放器」。工作量 3-5 人月，且丧失「刷推荐流、评论区、点赞」这些已写进 README 卖点的能力。

## 5. 建议路径

1. **现在（0 成本）**：不动框架。先把 v0.1.16 里已经起的 Rust 核心用满——把 `stream-extractor` 的签名/拼接、`updater` 的哈希校验继续搬进 `livehub-core`；顺带把 `livehub-core` 的 3MB 预编译 `.node` 从仓库里拿掉（见安全审查）。
2. **中期（可选，2-4 人月）**：如果驱动力是「装包 150MB、内存 200MB+」，走方案 B：Tauri 2 + WebView2，React 那 11.5k 行可以原样搬（只换 IPC 绑定层），Rust 侧接 WebView2 COM 把请求头注入/脚本执行补上，直连播放改走 Rust 本地代理。**Windows-only 是这个方案的隐含前提**，要跨平台就得回到 Electron。
3. **不建议**：为了「用上 GPUI」而选方案 C/D。UI 换框架的收益是「渲染更快、包更小」，但在这个项目里 UI 不是瓶颈，webview 才是；投入 4-6 人月换来的是一个需要自己维护 Chromium 版本的 Electron 替代品。

## 6. 一句话总结

- 「Rust 化」：**值得，而且已经在做**——把签名、编解码、校验、持久化继续搬进 `livehub-core`，收益是安全（顺带消掉斗鱼 `vm` 逃逸）和 CPU。
- 「换掉 Electron」：**只有 Tauri + WebView2 是现实选项**，且仅限 Windows。
- 「GPUI 重构」：**只有砍掉网页模式才成立**；否则 GPUI 必须外挂 CEF，成本高于收益。
