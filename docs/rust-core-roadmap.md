# livehub-core 扩展路线：Rust 核心还适合承接什么

> 对象：`yourown-live` v0.1.16（`a32c1c9`）。
> **核实状态（2026-12-08）**：本文全部「现状」断言已逐条比对 `a32c1c9` 源码与 `security-review.md` §9 修复记录。
> 本文只回答一个问题：**在保持 Electron + React 架构不变的前提下，`crates/livehub-core` 接下来适合搬哪些逻辑进来。**
> 关于「是否用 GPUI / Qt 重写 UI」见 [rust-ui-refactor-assessment.md](./rust-ui-refactor-assessment.md)；关于安全与隐私边界见 [security-review.md](./security-review.md)。

> **修订记录（2026-12-08）**：初版把「斗鱼签名仍在主进程 `node:vm`」和「弹幕 IPC 逐条发送」当作 P0 的两个现状前提，**两者在本文锚定的 `a32c1c9` 上均已不成立**：
> 前者已由 `security-review.md` §9 修复（签名移入隐藏 sandbox 渲染进程），后者在 `danmaku-manager.ts` 早期版本就已是 120ms 合批。
> 因此 P0 已重排，原 P0-1 / P0-2 降级并改写，详见 §3 与 §6 的「初版勘误」。

## 1. 判据：什么该进 Rust 核心

`livehub-core` 是 `napi-rs` 编译出的 `.node` 插件，由主进程通过 `src/main/native-core.ts` 加载。它适合承接：

- **CPU 密集的字节 / 字符串处理**：签名、编解码、压缩、校验、聚合；
- **不依赖 Chromium session / DOM / canvas 的逻辑**：不需要登录 Cookie、不需要执行网页脚本；
- **粗粒度、低频或批量调用**：一次调用处理一批数据，摊薄 N-API 跨边界成本；
- **安全敏感的算法**：放进 Rust 可减少解释执行面和动态代码注入面（注意：安全收益的前提是"这段逻辑原本真的不安全"，不要为了叙事虚构这一前提）。

反过来，**凡是依赖 Electron 登录态会话、网页渲染或逐帧 UI 的，都不该进 Rust**（见第 4 节）。

## 2. 现状

已暴露的 N-API 能力（`crates/livehub-core/src/lib.rs`、`src/main/native-core.ts`）：

| 类别 | 方法 |
| --- | --- |
| 弹幕解码 | `decodeDouyuFrame`、`decodeBilibiliPacket`、`decodeHuyaFrame`、`decodeDouyinFrame` |
| 弹幕编码 | `encodeDouyuStt`、`encodeBilibiliPacket`、`encodeHuyaHb`、`encodeHuyaJoin`、`encodeDouyinHb` |
| 签名 / 反爬 | `signBilibiliWbi`、`buildHuyaAnticode` |
| ~~过滤~~ | ~~`NativeKeywordFilter`~~ — **已移除**（无调用方的死代码，2026-12-08 删除，见 §7） |
| 诊断 | `get_core_info`、`benchmark_native_danmaku`（**计数 bug 已修，见 §7**） |

调用方集中在 `src/main/danmaku-manager.ts`（解码/编码）与 `src/main/stream-extractor.ts`（WBI 签名、虎牙 anticode）。Rust 核心**目前不参与视频解码**，也不出现在渲染进程。

**三条容易被写错的事实**（初版就写错了）：

1. **斗鱼签名已不在主进程**。`src/main/douyu-signer.ts` 现在是隐藏 `BrowserWindow`（sandbox + contextIsolation + 独立 partition + about:blank），远程脚本只在 Chromium 沙箱内跑，MD5 改为沙箱内纯 JS 实现。全仓 `vm.` / `createContext` / `runInContext` 只剩注释命中，无实际调用。
2. **弹幕 IPC 已经是批量**。`danmaku-manager.ts` 的 `enqueue()` 走"按槽位有界队列 + 120ms `flushTimer`"，由 `main.ts` 一次性 `send('livehub:danmaku-batch', batch)`。所谓"IPC 风暴"已在 JS 层治理过。
3. **`NativeKeywordFilter` 曾是死代码，现已删除**。TS 侧只有接口声明与构造函数类型，全仓无任何 `new NativeKeywordFilter(...)`；关键词屏蔽目前在渲染层做。

## 3. 值得做（按修正后的优先级）

### P0-1 真实硬解 / GPU 能力探测（原 P1-3，升为唯一 P0）

- **现状**：README 与设置面板宣称「硬解检测」，但 `src/renderer/codec-probe.ts:30-61` 只用 `canPlayType` / `MediaSource.isTypeSupported` 探测**格式支持**，并未检测硬件解码器是否生效；启动参数只统一开启 `enable-features=PlatformHEVCDecoderSupport` 等开关（`src/main/main.ts:75-82`），实际硬解路径完全交给 Chromium + Windows。`LivePane.tsx` 里已有的"当前硬解异常"提示也只是按流式回退判断的，不是真实解码器状态。
- **为什么适合**：Rust 通过 Windows API（MediaFoundation / DXVA）枚举可用解码器，是典型的低频 FFI 调用；能回答「AMD 显卡是否真的在硬解 HEVC/AV1」这类当前无法回答的问题。
- **为什么升到 P0**：这是全文唯一**现状描述准确 + 不触碰播放链路 + 风险最低 + 用户可感知**的项。纯新增只读接口，不改变任何既有行为，回退成本为零。
- **收益**：诊断面板给出真实结论而非格式猜测；AMD / 多 GPU 用户的黑屏或回退问题可自助定位。
- **落地形态**：新增 `probeHardwareDecoders()`，返回 H.264 / HEVC / AV1 的硬解可用性及设备名，经 IPC 暴露给设置面板；保留 `codec-probe.ts` 作为浏览器侧补充。
- **验收**：在 AMD 独显、Intel 核显、无硬解环境三种机器上与 `chrome://gpu`、`chrome://media-internals` 交叉验证。

### ~~P1-2 日志脱敏与备份校验~~（原 P2-6；**评估后撤销，见 §7-3**）

- **现状**：`src/main/main.ts` 等处已有 JS 版 Cookie / sessionid 过滤；备份 JSON 的导入去重合并也在 JS。属于"已经在做但分散在 JS 各处"的逻辑。
- **为什么升到 P1**：`security-review.md` §8 指出观看时长统计是一份**明文、未加密的本地行为档案**。脱敏与原子写入是和它直接相关的收尾工作，且与 §3 P2-3 共用同一套持久化关注点。纯字符串处理 + serde 校验，无 DOM 依赖。
- **收益**：避免敏感字段落盘，降低备份格式不一致的风险。
- **落地形态**：`serde` schema 校验 + 脱敏规则集合 + 原子写入，一次调用处理整份日志 / 备份文件。
- **注意**：需先确认现有 JS 版脱敏规则全集，避免 Rust 版与 JS 版规则漂移——这一项本身就该做成"JS 产出规则、Rust 执行"以外的单一真源。

### P2-3 看板统计增量聚合（原 P2-5）

- **现状**：`src/shared/watch-stats-tracker.ts`（678 行）实现自然陪伴时长去重、并发流累计、有声主听时长及多周期聚合。
- **为什么适合**：长时间运行的数据聚合，可在 Rust 侧增量维护、定时批量输出。
- **注意**：**先测量再决定**。当前是 678 行纯内存 JS 聚合，数据量是"每天几十上百条分屏时长记录"的量级，不像能形成可观测热点。若 profiling 显示它不在火焰图上，这一项应当**关闭而不是排期**。
- **收益（待验证）**：降低长时间挂机后的主线程计算压力。

### P2-4 弹幕批量下沉（原 P0-2，降级；其 4b/4c 已完成，见 §7）

初版把这条列为 P0，理由是"直接把逐条 IPC 改成批量，减少 IPC 次数"。**前提不成立**：`enqueue()` 已有 120ms 合批，IPC 次数早已被压缩。降级后真正剩下的只有一条：

- **4a（观察项，不排期）**：逐帧解码 + 逐条 `enqueue` 仍在主进程 JS 里跑。**触发条件**：先加 event loop 延迟采样（`perf_hooks` 的 `monitorEventLoopDelay`，约十几行），在 `2×2` 四路 + 8000 条弹幕下测得 **P99 > 20ms** 才谈下沉；否则永久关闭。**验收指标必须是"主进程 event loop 延迟 / 每 tick 耗时"，不能用 IPC 计数**——IPC 次数这里根本不是瓶颈。
- ~~**4b（先修 bug）**~~：已完成，见 §7-1。
- ~~**4c（可清理）**~~：已完成（选择删除），见 §7-2。

### ~~P2-5 四平台签名收敛到 Rust~~（原 P0-1；**评估后撤销，见 §7-3**）

- **现状**：`src/main/douyu-signer.ts`（289 行）是隐藏 sandbox 渲染进程里的远程脚本执行；`src/main/douyin-abogus.ts`（340 行）是本地纯 JS 的 `a_bogus` 实现（无 `vm` / `eval`）。**两者都已不在主进程 `node:vm` 里**。
- **为什么降级**：初版给出的首要收益"消除 `node:vm` 攻击面"**已经由 `security-review.md` §9 修复兑现**，不再是可争取的收益。剩下的是纯工程收益：四平台签名（WBI、虎牙 anticode 已在 Rust；斗鱼、抖音在 JS）收敛到同一层，便于一致性测试与容灾。
- **收益（重新界定）**：实现统一、测试面收窄；**不再宣称安全收益**。
- **注意**：斗鱼签名是"执行平台下发的远程 JS"，天然依赖 JS 运行时语义，**不适合**搬进 Rust；能搬的只有抖音 `a_bogus`（`sm3` + 固定字节算法）。若要做，范围应缩到 `signDouyinAbogus` 一项，且必须保留 JS 回退。
- **验收**：用现有样本做 native / JS 逐字节一致性对比。

### P3-6 虎牙 HEVC Annex-B 重封装（原 P1-4，降级为"不建议做"）

- **现状**：`src/renderer/player/huya-hevc-flv.ts`（109 行）+ `huya-hevc-loader.ts`（55 行）在渲染进程做逐字节 transform，且**复用了 mpegts.js 的 `H265AnnexBParser`**。
- **为什么不建议做**：初版把这条列进"值得做"，但它自己在"注意"里写了"跨 N-API 边界开销高，必须批处理；若只在渲染进程使用，可优先评估 Rust→WASM"。两条子句合起来指向的结论是**不做**。补充两点初版没说的硬约束：
  - 它 import 的 `mpegts.js/src/demux/h265` 是 **mpegts.js 的内部未公开路径**，把这段逻辑搬走等于把"跟随上游内部 API"的耦合留给了 Rust / WASM，代价更大；
  - 渲染进程要访问 Rust 得走 `.node`（需开 nodeIntegration，与当前 webview 沙箱策略冲突）或 WASM（另一个构建产物与加载路径）。
- **结论**：**保持现状**。除非将来出现明确的渲染主线程热点数据，否则不排期。

## 4. 不适合进 Rust（明确边界）

| 逻辑 | 原因 |
| --- | --- |
| 抓流 HTTP 请求 | 依赖 Electron `session.fromPartition`（`src/main/stream-extractor.ts` 大量使用）携带登录 Cookie；Rust 无法直接复用，强迁需传递 Cookie，反而扩大泄露面 |
| 视频解码 / 播放 | 已由 Chromium MSE + `mpegts.js`/`hls.js` 承担；换引擎属于产品级改动，不属于核心扩展 |
| Canvas 弹幕渲染、webview 内页交互 | 需要 DOM / Chromium，Rust 核心接触不到 |
| 逐帧高频数据 | 跨 N-API / IPC 边界成本高于计算收益 |
| 窗口 / 托盘 / 快捷键 / 自动更新 UI | Electron 已实现且稳定，搬迁无收益 |
| 斗鱼签名脚本执行 | 本质是执行平台下发的远程 JS，需要 JS 运行时语义；已在 sandbox 渲染进程中运行，边界足够 |

## 5. 建议顺序

1. ~~**P2-4b** 修 `benchmark_native_danmaku` 计数 bug~~ — **已完成**（§7-1）。
2. ~~**P2-4c** 删 `NativeKeywordFilter` 死代码~~ — **已完成**（§7-2）。
3. **P0-1** 硬解探测：目前唯一"现状准确 + 只读 + 零回退风险 + 可感知"的项，**下一步就做这个**。
4. **P2-4a**：仅当 event loop P99 超过 20ms 时启动，否则关闭。
5. **P2-3**：先 profiling；不在火焰图上就关闭。
6. **P3-6**：不排期。
7. ~~P1-2 / P2-5~~：已评估撤销（§7-3）。

**总原则**：把 Rust 核心当**协议 / 字节层加速器**继续加厚，不碰网络会话和渲染层。每次只加粗粒度 N-API 方法，保留 JS 回退，用现有样本做一致性测试。**并且在写"现状"之前先读代码**——这份文档的初版就是因为照抄旧结论而整体偏了一个优先级。

## 6. 初版勘误表

| 初版断言 | 核实结果 | 位置 |
| --- | --- | --- |
| 斗鱼签名仍走主进程 `node:vm`，是安全逃逸面 | **已修复**，改为隐藏 sandbox 渲染进程；全仓无 `vm` 调用 | `security-review.md` §9、`douyu-signer.ts:1-22` |
| 过滤/去重/分槽位在 JS 侧逐条处理，IPC 是瓶颈 | **不成立**，已有 120ms 合批 + 按槽位有界队列 | `danmaku-manager.ts:598-645`、`main.ts:113-117` |
| 在 `KeywordFilter` 基础上扩展为批量过滤 | `NativeKeywordFilter` **无任何调用方**，属从零接入 | `native-core.ts:19-21,63` |
| 基线 P99 8.5ms 可用于验收 IPC 改造 | **口径错配**，8.5ms 是渲染帧间隔，与 IPC 计数无因果关系 | `README.md:43` |
| P1-4 Huya HEVC 适合搬进 Rust | 与自身"注意"条矛盾；且依赖 mpegts.js 内部未公开路径，**不建议做** | `huya-hevc-flv.ts:1-7` |
| `douyu-signer.ts` 275 行 | 实为 289 行（其余行数断言均准确） | `douyu-signer.ts` |

## 7. 落地记录（2026-12-08）

### 7-1 已修：`benchmark_native_danmaku` 抖音计数（`crates/livehub-core/src/lib.rs`）

原实现每轮把 `dy_msgs.len()` 与 `scratch.len()` 相加，却**从未把抖音消息本身累加进计数**（`dy_msgs` 是循环内新建的局部变量）。后果有两条，第二条比第一条严重：

1. `decoded_messages` 系统性少算抖音那一路；
2. `native-core.ts` 里已有 `res.decodedMessages !== jsDecoded` 的一致性断言——于是**每跑一次基准测试都会往诊断面板打一条"微基准消息计数不一致"警告**，且永远消不掉。

改为分别累加 `scratch.len()` 与 `dy_msgs.len()`。验证：native 与 JS 基线现在都返回 `14000`，警告消失。

### 7-2 已删：`NativeKeywordFilter`

从 `lib.rs` 删除 `NativeKeywordFilter` / `CompiledRule`、从 `native-core.ts` 删除对应接口与类型声明、从 `Cargo.toml` 移除不再使用的 `regex` 直接依赖（`regex` 仍作为 `regex-automata` 的传递依赖被编译，属正常）。

选择删除而非接入的理由：接入意味着要重新决定"关键词屏蔽放渲染层还是主进程"这个既有产品决定，那是另一个议题；而一个无人调用的 `.node` 导出是纯维护面（每次 N-API ABI 变化都要保证它能编译，却没人知道它还能不能工作）。

验证：`cargo check` 通过；`tsc -p tsconfig.electron.json`（`strict` + `noUnusedLocals`）零错误；`watch-stats` + `huya-hevc` 共 18 个用例全通过。

### 7-3 已撤销：P1-2 与 P2-5

**P1-2（日志脱敏）撤销**，两条独立事实推翻其前提：

- **没有日志落盘**。`src/main/diagnostics.ts` 是 120 条纯内存环形缓冲，经 IPC 直达设置面板渲染，全仓无任何写入磁盘的日志。于是"避免敏感字段落盘"这个收益前提不存在。
- **原子写入早已实现**。`watch-stats-persistence.ts` 已是 `tmpPath → writeFile → rename` 的标准原子写，还带 `tmpSeq` 防冲突与读取失败后的无损合并。文档原说的"要 Rust 来做原子写入"已经在做了。

剩下只有"统一 schema 校验"，而校验一个自己刚 `JSON.stringify` 出来的对象，恰是 Rust 最没有优势的场景。若确实关心 §8 的明文画像数据，"打开所在目录 / 清空"入口是纯 Electron 的工作，与 Rust 无关。

**P2-5（签名收敛）撤销**：唯一的硬收益（消除 `node:vm` 逃逸面）已由 `security-review.md` §9 兑现。剩余收益只有"实现统一"，而要为此引入 N-API 边界和一套必须逐字节恒等的对比测试；斗鱼那段本质是执行平台下发的远程 JS，本就搬不动，能搬的只有抖音 `a_bogus` 的 `sm3`。为统一一个工作正常的纯 JS 实现而增加边界，是负收益。

### 7-4 待做：P0-1 硬解探测

唯一尚未动工且仍然成立的项目。**注意**：`probeCodecCapabilities()` 的返回值直接参与 `LoginModal` 的设置面板渲染，新探测是异步的，**不得改动 `codecInfo` 这条既有同步链路**，应新增独立区块并单独走 IPC。非 Windows 或 MF 不可用时返回 `null` 让 UI 显示"未检测"，不做猜测。

### 7-5 遗留：测试套件的既有挂起

`tests/huya-stream.test.cjs` 与 `tests/bilibili-douyin-stream.test.cjs` 在当前环境下会挂起（`--test-timeout=0` 且存在未被 mock 覆盖的挂起路径），与本次改动无关。已改为按文件单独运行验证。建议后续给这两个文件加显式超时。
