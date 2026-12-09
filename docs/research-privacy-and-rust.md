# YourOwn Live：隐私 / 遥测审查与 Rust 适配性评估

> 审查对象：本地仓库 `/Users/ruslan/code/git/yourown-live`，版本 `0.1.14`（`package.json:3`）。
> 方法：只读取仓库内的实际源码、`package.json` / `pnpm-lock.yaml`、配置、README、CI 配置与静态资源；未使用博客或二手文章，未做运行时抓包。所有结论均给出 `file_path:line_number` 引用。
> 备注：`docs/` 目录只有截图，没有既有的笔记写作规范，故本报告按任务要求放在 `docs/research-privacy-and-rust.md`。

---

## 结论摘要（TL;DR）

- **A（隐私/遥测）**：项目**没有**任何开发者自建的遥测、统计、崩溃上报或用户画像 SDK；依赖列表里没有 Sentry / GA / PostHog 等（`package.json:63-80`，`pnpm-lock.yaml` 全文检索无匹配）。**但有两类必须说明的外发行为**：① 启动 5 秒后自动向 GitHub 发一次「检查更新」请求（`src/renderer/App.tsx:1108-1115`、`src/main/updater.ts:15-19`）；② 运行时按功能需要访问虎牙/斗鱼/B站/抖音的官方 API、WebSocket 与 CDN（`src/main/stream-extractor.ts`、`src/main/danmaku-manager.ts`）。登录态（平台 Cookie）只在用户主动登录时产生，保存在本机 Electron `persist:livehub` 分区，**不会回传作者服务器**。
- **B（Rust）**：**不值得引入 Rust**。这是一个以 Chromium WebView、MSE 播放器和内嵌网页为核心的 Electron 桌面应用；引入 Rust 带来的性能收益近乎为零，却会显著增加工具链、跨平台打包和维护成本。详见下文。

---

## A. 隐私与遥测审查

### A.1 已发现（Found）

#### 1. 启动后自动「检查更新」——唯一的开发者侧主动外联（低敏感）

渲染进程在 hydration 完成后 5 秒静默触发一次更新检查：

```ts
// src/renderer/App.tsx:1108-1115
// Silent background update check shortly after launch (never blocks startup or pops up abruptly)
useEffect(() => {
  if (!hydrated || typeof window.livehub?.checkForUpdates !== 'function') return;
  const timer = window.setTimeout(() => {
    void handleCheckUpdate();
  }, 5000);
  return () => window.clearTimeout(timer);
}, [hydrated, handleCheckUpdate]);
```

该 IPC 在 `src/main/main.ts:1857-1859` 转入 `checkForAppUpdates()`，最终请求 GitHub 官方 Release API 与兜底网页：

```ts
// src/main/updater.ts:15-19
const GITHUB_OWNER = 'Gyf0402';
const GITHUB_REPO = 'yourown-live';
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const LATEST_RELEASE_HTML_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
```

```ts
// src/main/updater.ts:271-284
const ua = `YourOwn-Live/${currentVersion}`;
const res = await fetchWithTimeout(
  LATEST_RELEASE_API_URL,
  {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': ua,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  },
  10000
);
```

请求头里**只有应用版本号**（同样的方式见 `src/main/updater.ts:234`、`src/main/updater.ts:323`），没有用户 ID、设备 ID、Cookie 或本地路径。下载还有白名单校验（`src/main/updater.ts:111-123`：`github.com` 限定仓库路径 + `objects.githubusercontent.com` 等主机），且第三方镜像仅由用户在设置里主动选择、且必须有 SHA-256（`src/main/updater.ts:29-34`、`src/main/updater.ts:1076-1077`）。README 也向用户说明了这一行为（`README.md:146`）。

> 诚实提示：HTTPS 请求本身会向 GitHub 暴露出口 IP，这是任何「检查更新」都无法避免的；但代码里没有任何读取或上报本机 IP 的逻辑。

#### 2. 平台登录态 / 账号信息处理（本地存储，非遥测）

应用通过内嵌 Electron 窗口打开**各平台自己的登录页**，登录后 Cookie 由 Electron session 持久化在 `persist:livehub` 分区（`src/main/main.ts:80`、`src/main/main.ts:111`、`src/main/main.ts:243`）：

```ts
// src/main/main.ts:1463-1471
ipcMain.handle('livehub:open-login', (_event, platform: PlatformId) => {
  const meta = PLATFORMS[platform];
  if (!meta) return;
  openAuthPopupWindow(
    meta.loginUrl,
    `${meta.name} — 扫码/账号登录（Cookie 本地持久化）`,
    platform
  );
});
```

登录 URL 全部指向平台官方域名：虎牙 `https://i.huya.com/`、斗鱼 `https://passport.douyu.com/`、B站 `https://passport.bilibili.com/login?...`、抖音 `https://live.douyin.com/`（`src/shared/platforms.ts:29-60`）。应用**不自建账号体系、不接收用户输入的密码**。

登录态检测会读取 Cookie 并在 UI 显示账号提示（用户名/UID）：

```ts
// src/main/main.ts:242-266
const liveSession = session.fromPartition(LIVEHUB_PARTITION);
const cookies = await liveSession.cookies.get({});
const huyaCookie = findCookie('huya.com', ['yyuid', 'udb_uid', 'username']);
const huyaName = findCookie('huya.com', ['username'])?.value;
const douyuCookie = findCookie('douyu.com', ['acf_auth', 'dy_auth', 'acf_uid', 'acf_username']);
const biliCookie = findCookie('bilibili.com', ['SESSDATA']);
const biliUid = findCookie('bilibili.com', ['DedeUserID'])?.value;
const douyinCookie = findCookie('douyin.com', ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']);
const douyinUid = findCookie('douyin.com', ['uid_tt'])?.value;
```

```ts
// src/main/main.ts:277-294
return {
  huya: { loggedIn: Boolean(huyaCookie), accountHint: huyaCookie ? decodeSafe(huyaName) || `UID ${huyaCookie.value}` : undefined },
  douyu: { loggedIn: Boolean(douyuCookie), accountHint: ... },
  bilibili: { loggedIn: Boolean(biliCookie), accountHint: biliCookie ? (biliUid ? `UID ${biliUid}` : '已验证') : undefined },
  douyin: { loggedIn: Boolean(douyinCookie), accountHint: ... },
};
```

 Cookie 变化的监听只用于刷新 UI（`src/main/main.ts:375-380`、`src/main/main.ts:497-509`），用户可随时一键清除单个平台或全部 Cookie：

```ts
// src/main/main.ts:1475-1493
ipcMain.handle('livehub:clear-cookies', async (_event, platform?: PlatformId) => {
  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  if (!platform) {
    await liveSession.clearStorageData({ storages: ['cookies'] });
    return computeAuthStatus();
  }
  // ...按 domainPatterns 逐个移除 Cookie
});
```

这些数据仅用于「解锁高画质 / 发弹幕 / 同步关注推荐流」（`README.md:89`、`README.md:100`、`README.md:113`），并随应用数据一起留在 `%APPDATA%\yourown-live\`（`README.md:146`）。**没有任何代码把这些 Cookie、用户名或 UID 发送到作者控制的服务器。**

值得肯定的是，代码明确避免在部分请求中泄露登录态：

```ts
// src/main/stream-extractor.ts:222-225
async function getDouyinCookieHeader(forceRefresh = false): Promise<string> {
  // IMPORTANT: Never send logged-in Douyin sessionid / bd_ticket_guard_* cookies to web/enter,
  // otherwise Douyin's ticket-guard WAF rejects requests without signed client-data headers and returns empty body!
```

#### 3. 平台 API / WebSocket / CDN 请求（功能性，非遥测）

所有网络请求的域名都是直播平台或 GitHub，未出现任何开发者自有域名。代表性代码：

- B站 API：`src/main/stream-extractor.ts:616`、`src/main/stream-extractor.ts:745`、`src/main/stream-extractor.ts:815`、`src/main/danmaku-manager.ts:946`、`src/main/danmaku-manager.ts:974`；
- 虎牙 API：`src/main/stream-extractor.ts:291`、`src/main/danmaku-manager.ts:1122-1130`；
- 斗鱼 API：`src/main/stream-extractor.ts:92`、`src/main/stream-extractor.ts:1207`；
- 抖音 API 与 WebSocket：`src/main/stream-extractor.ts:1385`、`src/main/danmaku-manager.ts:1236-1248`、`src/main/danmaku-manager.ts:1267-1284`；
- GitHub 更新检查：`src/main/updater.ts:15-19`。

源码中出现的完整域名集合（去重）为：`live.douyin.com`、`live.bilibili.com`、`api.live.bilibili.com`、`api.bilibili.com`、`www.douyu.com`、`www.huya.com`、`m.huya.com`、`mp.huya.com`、`m.douyu.com`、`webcast.amemv.com`、`lf-c-flwb.bytetos.com`、`github.com`、`api.github.com`、`gh-proxy.org` 系镜像、`localhost`（开发服务器）、`baidu.com` / `xiaohongshu.com` / `weibo.com`（示例网页收藏）。**不存在自建统计端点。**

#### 4. 主动拦截第三方遥测 / 广告 / P2P（隐私正向）

项目显式屏蔽平台页面里的统计与广告信标：

```ts
// src/main/main.ts:320-345（节选）
const AD_AND_BLOAT_FILTER_URLS = [
  ...
  '*://statwup.huya.com/*',
  '*://ylog.huya.com/*',
  '*://stat.huya.com/*',
  '*://cm.bilibili.com/*',
  '*://data.bilibili.com/*',
  '*://*.hdslb.com/*bili-collect*',
  '*://*.bilibili.com/*bili-collect*',
  '*://*.bilibili.com/*reporter-pb/*',
  '*://analytics.oceanengine.com/*',
  '*://*.doubleclick.net/*',
  '*://*.google-analytics.com/*',
  '*://*.googletagmanager.com/*',
  '*://hm.baidu.com/*',
  '*://*.cnzz.com/*',
  ...
];
```

并在 `src/main/main.ts:463-481` 中通过 `webRequest.onBeforeRequest` 真正取消这些请求；`HARD_AD_AND_P2P_RE` 的正则见 `src/main/main.ts:369-370`。这部分等价于内置的反追踪器，对隐私是加分项。

#### 5. 本地诊断日志（内存中，用户主动复制才出本地）

日志只存在进程内存，上限 120 条，不写盘、不上传：

```ts
// src/main/diagnostics.ts:3-6
const MAX_DIAGNOSTIC_LOGS = 120;
let seq = 0;
const logs: DiagnosticLogEntry[] = [];
const listeners = new Set<(entry: DiagnosticLogEntry) => void>();
```

```ts
// src/main/diagnostics.ts:21-24
logs.push(entry);
if (logs.length > MAX_DIAGNOSTIC_LOGS) {
  logs.splice(0, logs.length - MAX_DIAGNOSTIC_LOGS);
}
```

IPC 仅提供读取/清空（`src/main/main.ts:1845-1848`），复制日志由用户点击触发：

```ts
// src/renderer/components/LoginModal.tsx:181-190
const handleCopyLogs = async () => {
  const text = logs.map((l) => `[${formatTime(l.ts)}] [${l.level.toUpperCase()}] [${l.source}] ${l.message}`).join('\n');
  try {
    await navigator.clipboard.writeText(text || '（暂无诊断日志）');
```

日志内容主要是房间号与连接状态（`src/main/danmaku-manager.ts:1085-1089`），其中会包含 B站 UID（同一行 `UID ${authUid}`），但**未发现记录 Cookie、`SESSDATA`、`bili_jct` 等凭据**。

#### 6. 剪贴板与截图（全部为本地、用户主动触发）

- 复制直播链接：`src/main/main.ts:1239`、`src/main/main.ts:1295`；
- 用户点「截图」按钮时，把当前视频帧画到 canvas 再通过 IPC 写入剪贴板：`src/renderer/components/DirectPlayer.tsx:367-384` → `src/main/main.ts:1832-1843`（`clipboard.write([...])`）；没有 `desktopCapturer` 全屏录制，也没有上传截图的代码。

#### 7. 权限白名单（无敏感权限）

两个 session 的权限请求处理器都只放行最小集合：

```ts
// src/main/main.ts:486-495
liveSession.setPermissionRequestHandler((_wc, permission, callback) => {
  callback(
    permission === 'fullscreen' ||
      permission === 'media' ||
      permission === 'mediaKeySystem' ||
      permission === 'pointerLock' ||
      permission === 'clipboard-sanitized-write'
  );
});
```

默认 session 同样处理（`src/main/main.ts:1366-1373`）。

> **更正（2026-12-08）**：本文原写「`media` 指网页播放音频（非摄像头/麦克风采集）」，这句是错的。Electron 文档里 `media` 就是「请求访问媒体设备（摄像头、麦克风、扬声器）」，音视频播放本身不需要任何权限。该白名单项意味着任意页面可静默拿到摄像头/麦克风，已在 2026-12-08 的修改中移除（两处），详见 `docs/security-review.md` §2 与 §9。

#### 8. 本地状态持久化（非个人敏感数据）

收藏频道、设置、分屏与窗口位置写入 `%APPDATA%\yourown-live\livehub-state.json`：

```ts
// src/main/main.ts:137-139
function getStateFilePath(): string {
  return path.join(app.getPath('userData'), 'livehub-state.json');
}
```

```ts
// src/main/main.ts:219-238
const serialized = JSON.stringify(merged, null, 2);
saveQueue = saveQueue.catch(() => {}).then(async () => {
  const filePath = getStateFilePath();
  const tmpPath = `${filePath}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(tmpPath, serialized, 'utf-8');
  await fs.rename(tmpPath, filePath);
});
```

`localStorage` 仅用于保存更新渠道选择（`src/renderer/components/UpdateModal.tsx:27`、`src/renderer/components/UpdateModal.tsx:160`）。

#### 9. 抖音请求里的「设备参数」是伪造的，不是真实指纹

```ts
// src/main/danmaku-manager.ts:1236-1240
const enterUrl =
  'https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1' +
  '&device_platform=web&language=zh-CN&enter_from=web_live&cookie_enabled=true' +
  '&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32' +
  `&browser_name=Edge&browser_version=136.0.0.0&web_rid=${encodeURIComponent(entry.roomId)}`;
```

```ts
// src/main/danmaku-manager.ts:1261-1262
const userUniqueId = String(7319000000000000000n + BigInt(Math.floor(Math.random() * 999999999)));
```

这些是硬编码的反爬伪装参数和一个随机生成的观众 ID，**不是读取本机屏幕分辨率、系统平台、浏览器或硬件 ID 的结果**。渲染进程读取的 `window.devicePixelRatio` 只用于弹幕画布清晰度上限（`src/renderer/components/DanmakuOverlay.tsx:382`），不参与任何网络请求。

#### 10. 第三方 JS 执行（信任边界提示）

为了让抖音弹幕可用，应用会从抖音 CDN 拉取 `webmssdk.es5.js` 并在一个隐藏窗口中执行：

```ts
// src/main/danmaku-manager.ts:391-417
const sdkCode = await fetchWithTimeout(sdkUrl, { headers: { 'User-Agent': DESKTOP_UA } }).then((r) => r.text());
cachedDouyinSdk = { ttwid, sdkCode, expiresAt: now + 30 * 60 * 1000 };
```

```ts
// src/main/danmaku-manager.ts:428-444
const win = new BrowserWindow({
  width: 120, height: 120, show: false,
  webPreferences: {
    partition: 'douyin-signer', sandbox: true, contextIsolation: true,
    nodeIntegration: false, images: false, backgroundThrottling: true,
  },
});
await win.loadURL('https://live.douyin.com/robots.txt');
await win.webContents.executeJavaScript(`(() => { ${sdkCode}; return true; })()`);
```

这是平台自己的风控 SDK，不是统计/遥测 SDK，且运行在沙箱 + 独立分区 + 关闭 Node 集成的窗口中；但它确实是一段动态下载的远程代码在本地执行，属于应当知晓的信任边界。

---

### A.2 明确未发现（Not Found）

| 检查项 | 结论 | 证据 |
| --- | --- | --- |
| Sentry / Bugsnag / Rollbar 等崩溃与错误上报 SDK | **未发现** | `package.json:63-80` 依赖仅 `hls.js`、`lucide-react`、`mpegts.js`、`react`、`react-dom`、`ws`；`pnpm-lock.yaml` 全文检索 `sentry/posthog/analytics/mixpanel` 等仅命中 `es-set-tostringtag` 之类的无关 polyfill 包名 |
| Google Analytics / PostHog / umami / Mixpanel / 百度统计等统计脚本 | **未发现** | `index.html:1-13` 无任何外部脚本或统计代码；`vite.config.ts:6-22` 无相关插件；源码中 `google-analytics.com` 只出现在**拦截黑名单**里（`src/main/main.ts:352`、`src/main/main.ts:370`） |
| 自建后端 / 作者服务器上报端点 | **未发现** | 域名全集见 A.1 第 3 点；无 `fetch`/`axios` 指向非平台、非 GitHub 的域名 |
| 用户 IP / 地理位置采集 | **未发现** | 无 `geolocation`、`ip` 上报逻辑；`updater.ts:317` 的 "anonymous IP" 只是解释 GitHub 限流规则的注释 |
| MAC 地址 / 序列号 / CPU / 内存等硬件标识 | **未发现** | 无 `os.networkInterfaces()` / `os.cpus()` / `os.platform()` 等调用；抖音请求中的设备参数是硬编码伪造值（`src/main/danmaku-manager.ts:1236-1240`） |
| 设备指纹库 / canvas 指纹 | **未发现** | 无相关依赖；`toDataURL` 只用于用户主动截图（`src/renderer/components/DirectPlayer.tsx:367-384`） |
| 摄像头 / 麦克风 / 屏幕录制采集 | **代码未调用，但权限曾放行（已修）** | 无 `desktopCapturer`、`getUserMedia`、`mediaDevices`；但原文误判的 `media` 白名单（`src/main/main.ts:486-495`）实际是摄像头/麦克风权限，已于 2026-12-08 移除。`screen` 模块仅用于恢复窗口位置时的边界检查（`src/main/main.ts:805-814`） |
| 键盘记录 / 密码表单截取 | **未发现** | 登录完全交给平台官方页面（`src/shared/platforms.ts:29-60`），主进程只读特定名称的 Cookie 判断登录态（`src/main/main.ts:244-266`），不拦截表单 |
| 个人数据的 localStorage 存储 | **未发现** | `localStorage` 只存更新渠道（`src/renderer/components/UpdateModal.tsx:27,160`）；个人化的收藏/设置存本地 JSON 文件（`src/main/main.ts:137-139`），不上传 |
| 诊断日志自动上传 | **未发现** | 日志仅在内存（`src/main/diagnostics.ts:3-40`），只提供 IPC 读取/清空与主进程事件推送（`src/main/main.ts:115-119`、`src/main/main.ts:1845-1848`），复制靠用户手动触发（`src/renderer/components/LoginModal.tsx:181-191`） |
| 通知 / 剪贴板读取权限 | **未发现** | 权限处理器仅放行写剪贴板，不含 `notifications` 或 `clipboard-read`（`src/main/main.ts:486-495`、`src/main/main.ts:1366-1373`） |
| CI/CD 中的遥测 | **未发现** | `.github/workflows/release.yml:1-72` 只做 checkout、构建、SHA256 生成与 GitHub Release 发布 |

### A.3 需要注意的边界情况

1. **网页模式会加载平台原始页面**：README 明确说明「网页净化模式兜底」「刷推荐流、评论区、搜索、点赞全部原生可用」（`README.md:90`、`README.md:100`）。此时平台自己的脚本会在你的 WebView 中运行；应用虽拦截了一批已知信标（`src/main/main.ts:320-370`），但无法保证清除平台所有追踪行为。
2. **远程 JS 执行**：抖音 `webmssdk` 是动态下载执行的第三方代码（`src/main/danmaku-manager.ts:391-449`），信任边界需知晓。
3. **账号提示含 UID**：诊断日志和 UI 会显示 B站 UID / 虎牙用户名（`src/main/main.ts:280-292`、`src/main/danmaku-manager.ts:1088`），如果用户把诊断日志复制出去，这些标识会随之带出——但这是用户主动行为，不是自动上传。
4. **静态审查局限**：本报告基于源码静态分析，未进行运行时流量抓包；动态行为（如平台页面内脚本的实际请求）不在本次证据范围内。

---

## B. 是否适合引入 Rust

### B.1 这个项目的真实形态

- Electron 45 + React 19 + Vite 6 + TypeScript 5.8（`package.json:71-80`），构建命令是 `tsc --noEmit && vite build && tsc -p tsconfig.electron.json`（`package.json:10`），开发脚本是 Node 脚本启动 Vite（`scripts/dev.mjs:87-90`）。
- 核心能力是**浏览器技术栈本身**：`hls.js` / `mpegts.js` 走 MSE 播放在线流（`src/renderer/components/DirectPlayer.tsx:20-21`），硬解/GPU 光栅化靠 Electron 开关（`src/main/main.ts:66-78`），多屏网页模式直接承载完整平台网页（`README.md:98-100`），弹幕用 Canvas 渲染（`src/renderer/components/DanmakuOverlay.tsx:382`）。
- 主进程里有少量二进制协议代码：protobuf / TARS 编解码（`src/main/danmaku-manager.ts:132-193`）、Brotli 解压（`src/main/danmaku-manager.ts:3-7`、`src/main/danmaku-manager.ts:1026`）、斗鱼签名、MD5/WBI 签名等。
- 项目规模小、单人作者维护（`package.json:5`），CI 只做 Windows 打包（`package.json:12`、`.github/workflows/release.yml:13-34`）。

### B.2 引入 Rust 可能得到什么

理论上受益的只有主进程里那几个 CPU 侧的小模块：

- TARS / protobuf 编解码与 Brotli 解压可以用 Rust 写得更快更安全（`src/main/danmaku-manager.ts:132-193`、`src/main/danmaku-manager.ts:1026`）；
- 更新下载的分片与 SHA-256 校验（`src/main/updater.ts:36-39`、`src/main/updater.ts:655-853`）用 Rust 也能实现；
- 通过 WASM 或 napi-rs 可以只替换局部模块，不必全盘重写。

但这些路径的实际数据量都很小：弹幕包通常是几 KB 级，WBI 签名是一次 MD5，Brotli 解压由 `node:zlib`（已绑定原生 libz）完成。真正的性能瓶颈在**网络与 Chromium 视频解码/合成**，不在 JS 层。README 宣称的四屏流畅优化也是靠缓存与渲染调度实现的（`README.md:110`、`.github/workflows/release.yml:66-67`），并未遇到 JS 算力天花板。

### B.3 引入 Rust 要付出的代价

- **工具链**：需要 rustup / cargo / 目标平台工具链；napi-rs 还要处理 Node/Electron ABI 与 prebuild，跨版本升级 Electron（`package.json:76`）时可能需要重编原生模块。
- **打包**：`electron-builder` 配置目前极简（`package.json:14-62`），加入 `.node` 原生二进制后要处理 `asarUnpack`、匹配 win x64 产物（`package.json:38-52`），CI 也要在 `windows-latest` 上装 Rust 工具链（`.github/workflows/release.yml:13-34`）。
- **协作与维护**：项目目前一条命令即可构建（`package.json:10`），贡献者只需 Node + pnpm（`README.md:161` 附近）。引入 Rust 后任何想改弹幕解析或签名逻辑的人都必须懂两套语言。对一个单人维护的开源项目，这是显著的净负担。
- **若走 WASM**：避免 ABI 问题，但增加 wasm 构建步骤和胶水代码，而收益依旧微小。

### B.4 如果改用 Rust 重写（例如 Tauri）会失去什么

这不是「引入 Rust」，而是换架构，代价更大：产品依赖内嵌真实网页（平台登录页、推荐流、评论区）、MSE 播放器、以及需要在浏览器上下文里执行平台 JS SDK 做签名（`src/main/danmaku-manager.ts:420-449`）。Tauri 用系统 WebView（Windows 上是 WebView2，与 Chromium 行为并不完全一致），会动摇这些核心功能；等于把已经跑通、且维护者熟悉的 Electron 应用推翻重做。

### B.5 明确结论

** verdict：不适合。** 当前项目没有值得用 Rust 解决的瓶颈，引入 Rust 的收益远小于成本；保持 TypeScript + Electron 是正确选择。

只有在出现**可量化**的 CPU 瓶颈时（例如弹幕解析在主线程占用持续过高、导致掉帧）才需要重新评估；即便那时，优先做法也应是在现有 TS 代码里定位与优化（如 `src/main/danmaku-manager.ts` 的解析循环、`src/renderer/components/DanmakuOverlay.tsx` 的绘制路径），其次才是把**单个**有界模块做成 WASM，而不是引入 Rust 工具链或重写整个应用。

---

## 附：关键证据索引

| 主题 | 位置 |
| --- | --- |
| 依赖清单（无遥测 SDK） | `package.json:63-80` |
| 启动静默更新检查 | `src/renderer/App.tsx:1108-1115` |
| 更新请求与版本 UA | `src/main/updater.ts:15-19`、`src/main/updater.ts:270-284` |
| 下载域名白名单 | `src/main/updater.ts:111-123` |
| 登录入口（平台官方页） | `src/main/main.ts:1463-1471`、`src/shared/platforms.ts:29-60` |
| 登录态 Cookie 读取与展示 | `src/main/main.ts:242-294` |
| Cookie 清除 | `src/main/main.ts:1475-1493` |
| 广告/遥测域名拦截 | `src/main/main.ts:320-370`、`src/main/main.ts:463-481` |
| 权限白名单 | `src/main/main.ts:486-495`、`src/main/main.ts:1366-1373` |
| 本地状态文件 | `src/main/main.ts:137-139`、`src/main/main.ts:219-239` |
| 诊断日志（内存、上限、手动复制） | `src/main/diagnostics.ts:3-40`、`src/renderer/components/LoginModal.tsx:181-191` |
| 截图写入剪贴板 | `src/renderer/components/DirectPlayer.tsx:367-384`、`src/main/main.ts:1832-1843` |
| 抖音伪造设备参数 | `src/main/danmaku-manager.ts:1236-1240`、`src/main/danmaku-manager.ts:1261-1262` |
| 远程 JS SDK 执行 | `src/main/danmaku-manager.ts:391-449` |
| MSE / 播放器依赖 | `src/renderer/components/DirectPlayer.tsx:20-21` |
| 构建与运行环境 | `package.json:8-13`、`scripts/dev.mjs:87-90`、`vite.config.ts:6-22` |
