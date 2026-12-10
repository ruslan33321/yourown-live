# 单路纯净流录制（Pane Recording）— 设计

日期：2026-12-10 · 状态：**已批准**

## 意图

在直播分屏上提供「录制」按钮：点击开始录制该分屏正在播放的**那一路纯净原画流**，再次点击停止，落盘为本地 MP4，事后用 PotPlayer 回看。

参考斗鱼桌面客户端的录制（目录设置 + 开始/停止），但形态刻意收窄：只录单路源流，不录屏幕。

## 目标

- 单个分屏内一键开始 / 停止，录制中显示已录时长。
- 录制内容 = 该分屏当前画质的**原始字节流**，不转码、不合成弹幕、不含界面。
- 保存目录可在设置中选择，并提供「打开文件夹」。
- 录制中主播断流 / CDN 失效时自动重连，尽量续录同一文件。
- 崩溃或断电时，已录内容仍可播放。

## 非目标

- 不录整屏布局、弹幕层、投屏画面。
- 不转码（不做 H.264 / HEVC 互转），不引入 ffmpeg。
- 不做离线 / 托盘后台录制。
- 不做录制文件列表 UI（接口预留，后续可加）。
- 不保证剪辑软件兼容性（只为回看服务）。

## 反目标

- 录制导致播放卡顿或主界面掉帧 —— 该功能就失败了。
- 停止后录制文件无法播放 —— 该功能就失败了。
- 静默丢失超过约 2 秒画面而不告知用户。

## 约束

- 主播放器经 mpegts.js / hls.js 走 MSE，`<video>` 的 `captureStream()` 不可用，不能"抓画面再录"。
- 渲染进程 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`，敏感能力必须走主进程 + preload。
- 已有原生核心 `crates/livehub-core`（napi-rs，cdylib，产出 `livehub-core.<platform>-<arch>.node`，打包时 `asarUnpack`）。
- 流地址由 `resolveDirectStream` 给出：`flvUrl` / `flvFallbackUrl` / `hlsUrl`，带 `referer` 防盗链；主进程已 `registerStreamHost`。
- **虎牙高码率链路是 Annex-B 裸 HEVC 封装在 FLV 内**（`huya-annexb-hevc` 加载器），不是标准 FLV H.264，demux 需单独处理。
- **防盗链头部在浏览器侧由 `webRequest.onBeforeSendHeaders` 注入**（`main.ts:482`），Rust HTTP 栈不经过该 hook，必须自行携带 `Referer` / `User-Agent` / 必要的 `Cookie`。
- 典型单次录制 ≤ 1 小时；原画 4–8 Mbps，单文件约 2–4 GB。
- 目标平台 Windows x64 为主，macOS arm64 亦需可用。

## 方案选择

**A. 渲染进程 canvas + MediaRecorder 重编码。** 零依赖、画面一致，但全程实时编码、CPU 高、画质有损、丢掉原画码率。与"纯净原画"相悖，否决。

**B. 主进程派生 ffmpeg 子进程（`-c copy`）。** 最快最稳，但需分发数十 MB 二进制、多平台构建、进程生命周期管理。为"搬字节"引入重量级外部依赖，否决。

**C. 在 `livehub-core` 内用 Rust 实现录制器（选中）。** 拉流、demux、封装、写盘全在 Rust 侧，napi 只暴露 start / stop / status。复用现有 native 构建链，不新增外部二进制；tokio 多线程不占 Electron 主线程。代价是自行实现 FLV → fMP4 封装（本次主要工作量）+ 虎牙 Annex-B HEVC 转换。

## 已决决定

1. **落盘格式：fragmented MP4，边录边写分片。** 崩溃最多丢最后一个分片（约 2 秒）。理由：用户要求 MP4；普通 MP4 停止时才补写索引头，异常即全损。
2. **不转码，HEVC 原样写入。** 用户使用 PotPlayer，两种编码均可播；停止时若为 HEVC 提示一句"建议用 PotPlayer / VLC 播放"。
3. **录制跟随的边界：同一主播的源变化（CDN 切换、播放器降级）跟随；换主播 / 关分屏则停止录制并先确认。** 录制画质锁定在开始录制那一刻，录制中手动改画质不跟随。
4. **一个分屏一路录制，多分屏可并行。**
5. **录制画质：默认跟随分屏当前画质（原画），设置项可固定档位。** 录制不提供转码级压缩；省空间手段是清理提示而非降画质。
6. **断流重连最多 3 次，失败后收尾为单文件并标记"中断"**，不另起第二个文件。
7. **崩溃恢复：启动时扫描未完成的录制（`.part`），自动转正为 `.mp4` 并提示。**
8. **换台 / 关闭分屏导致录制停止时，弹一次确认**，避免误触吞掉长时间录制。
9. **"是否在看"不作为停止条件**：只认分屏是否存在且绑定同一个主播；布局切换、最小化、切到其他槽位都不停录。
10. **第一版只做「打开文件夹」，不做录制列表。** napi 的 stop 返回 `{ filePath, durationMs, bytes, codec }`，为将来列表预留。
11. **录制目录设置项 + 占用提示**：达到阈值时提示清理，不自动删除任何文件。

## 组件边界

**Rust（`crates/livehub-core/src/recorder/`）**

- `start_recording(opts)`：`{ id, url, fallbackUrl?, referer, userAgent, cookie?, outputDir, fileNameHint }`。内部 tokio 任务：拉流 → demux（标准 FLV 与虎牙 Annex-B HEVC 两条路径）→ 提取参数集构造解码配置 → 样本写入 fMP4 分片 → 周期 flush。
- `stop_recording(id) -> { filePath, durationMs, bytes, interrupted, codec }`。
- `get_recording_status(id) -> { state, durationMs, bytes, lastError }`。
- `recover_pending_recordings(dir) -> PendingRecording[]`：启动期扫描并转正未完成文件。
- 重连退避 1s / 2s / 5s，上限 3 次；超限收尾并置 `interrupted`。

**主进程（`src/main/recorder-manager.ts`）**

- 维护 `paneUid → recordingId` 映射（用分屏稳定身份 `uid`，不用 `slotIndex`——互换槽位时分屏身份随内容移动）。
- 注入保存目录与文件名：`{平台}_{主播名}_{yyyyMMdd_HHmmss}.mp4`，做文件名清洗与重名去重。
- IPC：`livehub:recorder-start` / `-stop` / `-status` / `-open-dir` / `-recover-pending`。
- 保存目录未设置时回退到「视频 / Your Own Live Recordings」，首次使用时创建。

**渲染进程**

- `LivePane` 工具栏加录制按钮，录制中显示计时并高亮；换台/关闭时若在录制，走既有确认弹窗模式。
- `AppSettings` 增加 `recordDir?: string`、`recordQualityMode?: 'follow' | <qualityId>`、`recordDiskWarnGb?: number`。
- 停止后轻提示保存路径，可点击打开文件夹。

## 由构建者定

- ~~fMP4 封装 crate 选型~~ **已定为 `muxide` 0.5.0**（原生 `FragmentedMuxer`，提供 init/media segment 原语，支持 HEVC VPS/SPS/PPS，替我们处理 hvcC）。已查证 `mp4` crate 不支持分片输出、`fmp4` crate 不存在、`mp4box` 只能读不能写。保底方案：封装层 `mp4_writer.rs` 是唯一接缝，必要时可换 `mp4-atom` 手写。
- FLV demux 实现方式。
- 虎牙 Annex-B → AVCC 转换的具体实现位置（demux 层 vs 独立转换层）。
- Cookie 复用范围：是否统一从 `liveSession` 导出 cookie 注入 Rust 请求。
- 分片时长 1s 或 2s（倾向 2s）。
- 磁盘空间预检是否纳入第一版
- 录制目录占用统计的实现方式与阈值提示形态。

## 验收

- 虎牙 / 斗鱼 / B站 各录 ≥ 10 分钟，停止后文件可用 PotPlayer 播放，时长与实际一致。
- 录制期间播放不卡顿、主界面操作正常。
- 录制中强制结束进程，重启后文件可播放且包含至崩溃前的内容。
- 虎牙 HEVC 源录制完成后可正常播放。
- 录制中主播断流，重连后仍为单文件且连续。
- 换台时弹确认；确认后录制停止且文件完整。
