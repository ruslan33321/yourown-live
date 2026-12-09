# YourOwn Live 安全 / 隐私 / 遥测审查

> 对象：本地仓库 `/Users/ruslan/code/git/yourown-live`，版本 `0.1.14`（`package.json:3`）。
> 方法：逐文件静态阅读主进程 / preload / 渲染层 / CI，另对 `node:vm` 逃逸做了一次本地复现实验（只验证可达性，未执行任何破坏性操作）；未做运行时抓包。
> 与旧文的关系：`docs/research-privacy-and-rust.md` 已覆盖隐私与遥测，本文重点补安全面，并**更正**该文 A.1 第 7 条关于 `media` 权限的判断（见 §2）。

## 结论摘要

| 级别 | 问题 | 位置 | 一句话 |
| --- | --- | --- | --- |
| **P0** | 斗鱼签名脚本在**主进程** `node:vm` 中执行，可逃逸到 Node（已实测） | `src/main/stream-extractor.ts:1055-1117`、`:1206-1213` | 远程 JS 一旦被篡改 = 主进程任意代码执行 |
| **P1** | `media` 权限默认放行 = 任意网页可静默开**摄像头 / 麦克风** | `src/main/main.ts:487-495`、`:1366-1373` | 与「隐私纯净」卖点直接冲突 |
| **P2** | webview 信任边界未收口：不校验 `will-attach-webview`、`src` 不限协议、`allowpopups`、无 CSP | `src/main/main.ts:1051-1055`、`src/renderer/components/LivePane.tsx:90,2344-2404`、`index.html:1-13` | 渲染层一旦被攻破，防线很薄 |
| **P2** | 发布链：安装包**未签名**、SHA-256 可缺省、镜像节点、CI action 未锁 commit | `src/main/updater.ts:1067-1088,1253-1290`、`.github/workflows/release.yml:9,16-56` | 供应链是当前最短的一块板 |
| **P3** | 登录弹窗钓鱼 / 短链解析 SSRF / CORS 通配 / IPC 不校验 sender / 分区共用 / 日志含 UID | 见 §5 | 单独利用价值不高，建议顺手收口 |

> **2026-12-08 更新**：P0（斗鱼 vm）与 P1（`media` 权限）已修复，另完成两条 P1 供应链改动，见 §9。

## 1. P0：斗鱼签名脚本在主进程 VM 中执行（可逃逸）

抓流时会从斗鱼拉一段**按房间下发**的签名 JS，直接放进主进程的 `vm` 上下文执行：

```ts
// src/main/stream-extractor.ts:1206-1213
const encRes = await douyuFetchJson<{ data?: Record<string, string> }>(
  `https://www.douyu.com/swf_api/homeH5Enc?rids=${encodeURIComponent(rid)}`
);
const freshCode = encRes?.data?.[`room${rid}`] || '';
const compiledCtx = compileDouyuSignerContext(freshCode, rid);
```

```ts
// src/main/stream-extractor.ts:1071-1085
const sandbox = Object.assign(Object.create(null) as Record<string, unknown>, {
  __rid: rid, __did: '', __tt: 0,
  CryptoJS: { MD5: (s: unknown) => ({ toString: () => md5(String(s ?? '')) }) }, // ← 宿主函数
});
const ctx = vm.createContext(sandbox);
vm.runInContext(jsCode, ctx, { timeout: 500 });
```

`node:vm` 明确**不是安全边界**（Node 官方文档原话），而这里还把宿主（主进程）里创建的函数对象塞进了沙箱。沙箱内只要拿到它就能取回宿主 realm 的 `Function`，从而拿到 `process`。本地实测（与本仓库同构的最小复现）：

```
inside vm typeof process: undefined          # 沙箱内确实看不到 process
escape result: object|undefined              # 但通过 CryptoJS.MD5.constructor 可拿到宿主 process
getBuiltinModule reachable from sandbox: function
```

也就是说 `CryptoJS.MD5.constructor("return process.getBuiltinModule('node:child_process')")()` 即可在**主进程**加载 `child_process`。可达性不需要特殊条件：只要用户打开任意一个斗鱼直播间（纯净直连或网页模式）就会触发。

同一仓库里抖音的做法是正确参照——远程 SDK 放在 **sandbox + 独立分区 + 关 Node** 的隐藏窗口里跑（`src/main/danmaku-manager.ts:420-449`）。斗鱼这里是「同样的信任假设、大得多的爆炸半径」。

风险触发条件：能改写 `www.douyu.com/swf_api/homeH5Enc` 的响应（HTTPS 被中间人 / 系统装了企业根证书 / DNS 或 CDN 被劫持 / 账号或服务端被攻破）。门槛不低，但一旦发生就是「以用户权限执行任意代码」，不是弹个窗的级别。

**修复建议（按优劣）**

1. **搬进渲染进程**：复用抖音那套隐藏 `BrowserWindow`（`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、独立 partition），签名结果用 IPC 回传。改动量最小、边界最实在。
2. 若必须保留 `vm`：至少做到 ① 不传任何宿主函数（`md5` 改在沙箱内用纯 JS 实现）② `vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })` ③ 只传原始值 ④ 保留 500ms timeout。这能挡掉常见链，但**仍不是安全边界**，只能算降险。
3. 加基本体检：对返回代码做长度上限、只允许 `function ub98484234` 形态的预筛，异常直接放弃直连、退回网页模式。

## 2. P1：`media` 权限被放行 = 摄像头 / 麦克风

```ts
// src/main/main.ts:486-495（live 分区）；1366-1373（default session 同样一份）
liveSession.setPermissionRequestHandler((_wc, permission, callback) => {
  callback(
    permission === 'fullscreen' ||
      permission === 'media' ||          // ← 摄像头 / 麦克风 / 扬声器
      permission === 'mediaKeySystem' ||
      permission === 'pointerLock' ||
      permission === 'clipboard-sanitized-write'
  );
});
```

Electron 文档对 `media` 的定义是「请求访问媒体设备，例如**摄像头、麦克风和扬声器**」，而**单纯的音视频播放不需要任何权限**——这个白名单项对功能毫无必要。同时仓库没有配套的 `setPermissionCheckHandler`，所以判断完全依赖这一个返回值。

后果：直播分区里加载的任何页面（平台原站、广告 iframe、用户在「自由网页」分屏里打开的任意站点、导入的收藏 URL）调用 `navigator.mediaDevices.getUserMedia({ audio: true, video: true })` 时，不会出现任何授权提示，直接成功。应用自身代码里没有任何 `getUserMedia` / `mediaDevices` 调用，也就是说这项权限只可能被第三方页面用掉。

> 旧文 `docs/research-privacy-and-rust.md:230` 写「`media` 指网页播放音频（非摄像头/麦克风采集）」——这句是错的，应予更正。

**修复**：直接删掉 `media` 与 `mediaKeySystem`（若确认平台 DRM 会用到再单列）；如确有需要，改成按 `details.origin`（或 `details.requestingUrl`）白名单 + 一次性弹窗确认，并补 `setPermissionCheckHandler` 同步收紧。`fullscreen` / `pointerLock` / `clipboard-sanitized-write` 保留即可。

## 3. P2：webview 的信任边界没有强制收口

四处叠加，构成「渲染层一旦被攻破就几乎无阻力」的状态：

1. **`will-attach-webview` 只做记录，不做清理**（`src/main/main.ts:1051-1055`）：

```ts
mainWindow.webContents.on('will-attach-webview', (_event, webPreferences, params) => {
  const isFreeWeb = !webPreferences.preload;
  const isMobile = /iPhone|Mobile/i.test(params?.useragent || '');
  pendingWebviewMeta.push({ isFreeWeb, isMobile });
});
```

Electron 安全清单要求在这里**强制**写回 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`，删除不认识的 `preload`，并校验 `params.src`。当前完全依赖默认值，等于把「默认值不要变」当成安全策略。

2. **`src` 不限制协议**。自由网页分屏直接把 `pane.url` 灌进 `<webview src>`（`src/renderer/components/LivePane.tsx:2344-2357`、`:2391-2404`），而收藏导入只校验「`url` 是非空字符串」：

```ts
// src/shared/platforms.ts:470-521（节选）
if (!c.platform || !validPlatforms.has(c.platform) || typeof c.url !== 'string' || ...) return;
const url = c.url.trim();
if (!url) return;
```

导入一份手写 JSON 就能写入 `file:///...`、`data:text/html,...`，在应用自己的 webview 里渲染本地内容 / 钓鱼页。**建议**在 `parseBackupChannels` 与 `will-attach-webview` 两处都只允许 `http:` / `https:`。

3. **`allowpopups` 常开**（`src/renderer/components/LivePane.tsx:90`，两种 webview 都套用）。目前靠 `setWindowOpenHandler` 兜底（`src/main/main.ts:1156-1207`），但兜底逻辑是「URL 里只要含 `passport|login|oauth|qr|ptlogin|sso` 就当成登录页，开一个原生弹窗」（`:1186-1193`）。任意恶意页把用户带去 `https://evil.example/login` 就能得到一个标题为「平台账号登录（Cookie 自动同步至所有画面）」的原生窗口——钓鱼面。另外 `allowDuplicatePopup` 递归打开没有层数/频率限制，可做弹窗炸弹。

4. **渲染层没有 CSP**。`index.html` 无 `http-equiv`，主进程也没有在 `onHeadersReceived` 注入 `Content-Security-Policy`（`index.html:1-13`，`src/main/main.ts` 全文无 CSP）。渲染层挂着 `window.livehub` 这套 IPC（含下载/安装更新、读写状态），CSP 是最后一道廉价防线。

> 说明：Electron 20+ 默认 `sandbox: true`、`contextIsolation: true`，所以现状不是「已经能用」，而是「没有任何一处主动保证它继续成立」。这类问题一旦在迭代中退化，往往不会有人发现。

**修复**：见上四点逐条写死；另外给主窗口加 `will-navigate` 拦截（只允许 `file://` 应用自身 / dev server），避免主窗口被导航到远端后仍挂着 preload。

## 4. P2：更新与发布链

链路本身的设计是好的：下载域名白名单（`src/main/updater.ts:111-124`）、安装路径限定在 `temp/yourown-live-updates`（`:1253-1262`）、镜像必须配 SHA-256 才允许使用（`:1076-1084`）。但缺口在「校验可缺省」和「发布端未签名」：

- **SHA-256 是可选项**。`expectedSha256` 只来自 GitHub API 的 `digest` 字段或同一 Release 里的 `SHA256SUMS.txt`（`:1067-1074`）；两者都拿不到时，下载照常完成，`verifiedSha256` 为 false，然后照样能被「立即安装」按钮执行（`:1166-1188`、`:1268-1281`）。且校验值与被校验文件来自**同一发布通道**，只能防镜像/传输篡改，防不了仓库或 CI 被攻破。
- **安装包未做 Authenticode 签名**。`package.json` 的 `build` 段没有签名配置，Release 说明里也自认「开源软件未购买代码签名证书」。配合上一条，最终形态是「一个未签名、可能未校验哈希的 exe 被 `shell.openPath` 直接拉起」（`:1269`）。
- **CI 的第三方 action 用 tag 引用**（`.github/workflows/release.yml:16`、`:19`、`:23`、`:56`）。该工作流有 `contents: write`（`:9`），`softprops/action-gh-release@v2` 一旦 tag 被重指就能往 Release 里塞资产。建议全部锁到 commit SHA，并给发布 job 单独的最小权限。

**修复**：① 无 SHA 就拒绝安装（只允许「打开 GitHub 页面手动下载」）；② 有预算就上代码签名，没预算至少发布 `SHA256SUMS.txt` 的独立签名（可用 minisign/GPG 离线密钥）；③ CI action 锁 SHA。

## 5. P3：其余值得顺手收口的小口子

| 项 | 位置 | 说明 |
| --- | --- | --- |
| IPC 不校验 sender | `src/main/main.ts:1437-1889` | 所有 `ipcMain.handle` 都不检查 `event.senderFrame`。当前只有应用自身 preload 能调，但 webview 也是独立 renderer；建议统一断言 `sender === mainWindow.webContents.mainFrame` |
| 短链解析 SSRF | `src/main/main.ts:1579-1608` | 主进程 `fetch(..., redirect:'manual')` 跟随最多 8 跳，落点由用户粘贴的链接决定；仅在斗鱼/B站/抖音短链分支触发，只发 GET 不带 Cookie，风险有限，但建议限制落点主机 |
| CORS 通配 | `src/main/main.ts:1396-1426` | 对命中流媒体的响应删掉原有 `access-control-allow-*` 并改写为 `*`。只影响本应用 session，属实现直连的代价；建议收窄到确切的 CDN 主机与 `GET/HEAD` |
| 分区共用 | `src/main/main.ts:80`、`:535`，`LivePane.tsx:2354,2400` | 四个平台登录态和「自由网页」浏览共用 `persist:livehub`。Cookie 仍按域隔离，但广告追踪 Cookie、HTTP 缓存、站点数据混在一个罐子里，且没有「清空全部站点数据」的入口（只有按平台清 Cookie） |
| 诊断日志含账号标识 | `src/main/danmaku-manager.ts:1085-1089`，`src/main/diagnostics.ts:3-40` | 日志在内存、上限 120 条、不落盘不上传；但会带 B 站 UID。用户点「复制日志」贴到公开 issue 时会一起带出，建议默认打码 |
| 文档与实现不一致 | `README.md:100` | 说明「不注入直播净化脚本」，但自由网页分屏实际会注入 `FREE_WEB_POLISH_CSS` / HD 偏好脚本；不影响安全，但属于对外承诺偏差 |
| 自动播放策略 | `src/main/main.ts:74` | `autoplay-policy=no-user-gesture-required` 让任何页面可自动出声，建议按 pane 收敛 |

## 6. 隐私与遥测（结论沿用并小幅补充）

- **没有任何开发者侧遥测**：依赖里无 Sentry / GA / PostHog / umami；源码里 `google-analytics.com` 等只出现在**拦截黑名单**（`src/main/main.ts:320-370`）；诊断日志只在内存（`src/main/diagnostics.ts:3-40`）；没有自建上报端点、设备指纹、`desktopCapturer`、剪贴板读取。这一块是干净的。
- **唯一固定的开发者侧外联**是启动 5 秒后的 GitHub 更新检查（`src/renderer/App.tsx:1108-1115` → `src/main/updater.ts:268-315`），UA 里只有版本号，无设备 ID；但会暴露出口 IP，选镜像节点时还会把「正在更新哪个仓库」告诉 `gh-proxy.org` 等第三方。
- **账号凭据处理总体克制**：抖音直连有意只发匿名 `ttwid`、不碰登录 Cookie（`src/main/stream-extractor.ts:222-236`），值得保持。
- **新增的隐私风险就是 §2 的摄像头/麦克风**，以及 §3 的自由网页分屏与登录态共用一个分区。

## 7. 建议顺序

1. 摘掉 `media` / `mediaKeySystem`（一行改动，收益最高）。
2. 把斗鱼签名从主进程 `vm` 搬到 sandbox 渲染进程。
3. `will-attach-webview` 写死安全 webPreferences + 校验 `src` 协议；收藏导入加协议白名单。
4. 更新「无 SHA 不安装」；CI action 锁 commit。
5. 加 CSP、主窗口 `will-navigate`、IPC sender 断言、登录弹窗 URL 白名单（顺手做）。

## 8. v0.1.16 复核（2026-12-08 更新代码后）

仓库已 fast-forward 到 `a32c1c9`（v0.1.14 → v0.1.16，16 个提交）。

**已修**

- webview 沙箱：`will-attach-webview` 现在强制写回 `nodeIntegration=false` / `contextIsolation=true` / `webSecurity=true` / `sandbox=true`，`preload` 走 `app.asar` 与 `app.asar.unpacked` 双路径白名单，非 `http(s)` 的 `src` 直接 `preventDefault`（`src/main/main.ts:1088-1125`）。
- IPC 开始校验来源：`livehub:run-core-benchmark` 断言 `event.senderFrame === mainFrame`（`src/main/main.ts:1941-1946`）。其余 handler 仍未校验（§5）。

**仍未修**

- P0 原样保留：斗鱼签名仍在主进程 `vm`，宿主 `CryptoJS.MD5` 仍被注入沙箱（`src/main/stream-extractor.ts:1398-1411`），只是外面加了 context LRU。
- P1 原样保留：`media` 仍在两个权限白名单里（`src/main/main.ts:505-513`、`:1439-1446`）。

**新引入**

- **仓库里多了一个 3MB 原生二进制** `src/native/livehub-core.win32-x64-gnu.node`，主进程用 `createRequire` 直接加载（`src/main/native-core.ts:86-115`），`pnpm build` 的 `--sync-only` 会把它拷进 `dist-electron/native` 并 `asarUnpack` 打进安装包（`scripts/build-native.mjs`、`package.json:build.asarUnpack`）。这个 blob 无法 review、也无法证明与 `crates/livehub-core` 源码同源；能提 PR 的人替换它即可获得全量用户的主进程 RCE，比 §1 更省事。建议不提交二进制（CI 已能从源码构建），或至少记录校验和并在加载前比对。
- **观看时长统计是一份很精细的本地行为档案**：`%APPDATA%\yourown-live\livehub-watch-stats.json`，按主播记录累计 / 分日 / 24 小时分布时长，明文 JSON，可导出、可合并导入（`src/main/watch-stats-persistence.ts`、`src/shared/watch-stats.ts`）。已确认**不出网**（无 fetch/XHR/beacon），但属未加密的本机画像数据；建议在设置里给出路径、「打开所在目录」与清空入口。
- 抖音签名改为本地实现 `a_bogus`（`src/main/douyin-abogus.ts`，无 `vm`/`eval`），是正向变化；但 `src/main/danmaku-manager.ts:445` 仍向 sandbox 签名窗口注入远程 SDK 字符串，等级可接受。
- 新增 `pnpm test` 并接入 CI（`release.yml:33-38`），补上了测试门禁；`updater.ts` 未改动，未签名 + SHA 可缺省依旧。

## 9. 修复记录（2026-12-08）

按 §7 的优先级动手，已完成 P0 两项、P1 两项。

| # | 改动 | 文件 | 验证 |
| --- | --- | --- | --- |
| 1 | 移除两处 `media` 权限（摄像头/麦克风/扬声器） | `src/main/main.ts:505-513`、`:1439-1446` | 全仓无 `getUserMedia` / `mediaDevices` / `setSinkId`，不影响播放 |
| 2 | 斗鱼签名移出主进程 `vm`：改为隐藏 sandbox 渲染进程 + `about:blank`，远程脚本只在 Chromium 沙箱内执行 | 新增 `src/main/douyu-signer.ts`；`src/main/stream-extractor.ts` 只缓存脚本文本 | 严格模式 `tsc`（含 `noUnusedLocals`）零错误；用脚本模拟注入/调用/校验链路通过 |
| 3 | 预编译原生插件移出版本库，改由 `build:rust` / CI 从源码产出 | `.gitignore` 新增 `src/native/*.node`；`git rm --cached` 该 blob | 文件仍保留在本地工作区，`git status` 显示为已取消跟踪 |
| 4 | 更新器改为「无 SHA-256 不下载」 | `src/main/updater.ts:1086-1093` | 缺失校验值时抛出明确错误，引导到 Release 页手动下载 |

改动细节与取舍：

- **#2 的代价**：多一个隐藏渲染进程（约几十 MB 常驻，四平台共用同一个窗口，不随房间数增长）。换来的是「斗鱼那段远程 JS 再也碰不到 `process`」。这条与 README 里「零进程签名」的说法冲突，需要同步改文案。
- **#2 的实现**：`MD5` 改为在沙箱内用纯 JS 实现（不再注入宿主函数，逃逸链从根上断掉）；调用结果是 urlencoded 查询串，落库前做字符集/长度校验；脚本死循环或渲染进程崩溃时直接销毁窗口，下次重建。
- **#4 的副作用**：Release 若忘记上传 `SHA256SUMS.txt` 且 GitHub API 也没返回 `digest`，自动更新会明确失败并提示手动下载——这是有意的 fail-closed。
- **未做**：§5 的 IPC sender 统一校验、CSP、主窗口 `will-navigate`、登录弹窗 URL 白名单；以及 §7 第 5 项「把抓流/校验继续搬进 `livehub-core`」。这些留作后续增量。
