# 单路纯净流录制 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在直播分屏上提供录制按钮，把该分屏正在播放的纯净源流原样落盘为 fMP4，供用 PotPlayer 回看。

**Architecture:** 录制器实现在既有 Rust 原生核心 `crates/livehub-core` 中，napi 暴露 start/stop/status/recover；Electron 主进程的 `recorder-manager` 负责分屏映射、目录与文件名；渲染进程只做按钮与状态展示。渲染层不碰字节流。

**Tech Stack:** Rust (napi-rs 2.16, tokio, flv demux, fMP4 muxer) + TypeScript (Electron 45, React 19) + node:test。

**Spec:** `docs/superpowers/specs/2026-12-10-pane-recording-design.md`

## 实施记录（计划与最终实现的偏差）

本计划编写于实现之前。落地过程中有若干决定是计划没预料到的，以实际代码为准：

| 计划写的 | 实际实现的 | 原因 |
|---|---|---|
| napi 同步签名 | `#[napi] pub async fn`（启用 `tokio_rt`） | 拉流是长任务，同步会阻塞 Electron 主线程 |
| reqwest（rustls） | **wreq 0.15（BoringSSL）** | 斗鱼 CDN 对 rustls 指纹直接回 `fatal alert: HandshakeFailure`，浏览器形态的 TLS 栈才能通过 |
| fMP4 用 `mp4` crate | **muxide 0.5** | `mp4` 不支持分片；`fmp4` crate 不存在。关闭其默认 `cli` feature 以免引入 clap/indicatif |
| `demux_flv_tag(raw)` | `demux_flv_tag(TagType, raw)` | FLV tag type 在 11 字节 header 里，不在 body 里 |
| — | **接受无头 FLV 流** | 斗鱼 CDN 边缘节点会省略 9 字节文件头，直接从 tag 开始 |
| — | **音视频锚定首个视频时间戳** | 两条流在源端可能相差数十毫秒；以"先到者"为基准会让音频相对画面漂移 |
| — | `CONTEXT`：`strip = false` | `strip = true` 在 macOS arm64 产生 mis-aligned LINKEDIT，`.node` 无法 dlopen |
| — | `build-native.mjs` 同步跨平台产物 | `--sync-only` 原先只看宿主平台，在 macOS 打包会漏掉 Windows 的 `.node` |

排查工具（保留在仓库中）：`scripts/diag-douyu-signer.mjs`（斗鱼签名链路）、`scripts/diag-recording.mjs`（录制端到端）。

## Global Constraints

- 不引入 ffmpeg 或任何外部二进制；安装包体积不得因本功能显著增长。
- 不转码：AVC 录 AVC，HEVC 录 HEVC；不做编码互转。
- 落盘格式必须是 fragmented MP4，停止前即可播放；崩溃最多丢最后一个分片。
- 录制映射键必须用分屏稳定身份 `uid`，**禁止用 `slotIndex`**（槽位只描述位置，互换时分屏连同身份移动）。
- 渲染进程保持 `contextIsolation: true` / `sandbox: true` / `nodeIntegration: false`；所有文件能力走主进程 + preload。
- napi 函数一律同步签名（与现有 `getCoreInfo` 等一致），内部用 tokio 运行时，不得阻塞 Electron 主线程。
- 新增 `AppSettings` 字段一律为可选字段，保证旧存档可加载。
- 不执行任何文件删除操作；清理只做提示。
- Rust 构建走 `node scripts/build-native.mjs`（在 `crates/livehub-core` 内 `cargo build --release`），产物同步到 `src/native/` 与 `dist-electron/native/`。
- 测试命令 `pnpm test`（先 `tsc -p tsconfig.electron.json`，再 `node --test tests/*.test.cjs`）。

## Review Focus

- **虎牙 Annex-B HEVC 流**：FLV 内不是标准 AVCC，demux 必须转 AVCC 并抽 VPS/SPS/PPS 构造 hvcC，否则录出的文件无法播放。
- **防盗链头部缺失**：Rust 请求不带 `Referer`/`User-Agent` 时 CDN 返回 403，录制一开始就失败；需要明确的可诊断错误，而不是空文件。
- **录制中换台/关闭分屏**：用户期望在丢内容之前被拦下确认，而不是静默结束。
- **崩溃后的半成品文件**：用户期望重启后能直接播放，而不是在文件夹里发现 `.part`。
- **磁盘写满 / 目录不可写**：用户期望明确报错并停止录制，而不是静默写出损坏文件。（测试落在 Task 3 的 session 启动路径：目录不存在时 `create` 返回错误，`startRecording` 抛出并可读错误，不产生 `.part`。）
- **多分屏同时录制**：用户期望互不影响，一路失败不拖垮另一路。
- **退出 app 时仍在录制**：用户期望正常退出后文件直接可播，而不是留下 `.part`（Task 6 退出路径）。
- **录制目录里存在别的程序留下的 `.part`**：用户期望恢复扫描只认领自己的文件，不动别人的（Task 3 `PART_MARKER` + Task 4 测试）。
- **播放器降级到 HLS**：用户期望明确被告知“录不了”并保住已录部分，而不是静默中断或写出坏文件（Task 3 集成测试 + Task 7 检查点 + Task 9 验收 7）。

---

### Task 1: Rust 录制器骨架 — FLV demux 与样本提取

**Files:**
- Create: `crates/livehub-core/src/recorder/mod.rs`
- Create: `crates/livehub-core/src/recorder/flv_demux.rs`
- Modify: `crates/livehub-core/src/lib.rs`（新增 `mod recorder;`）
- Test: `crates/livehub-core/src/recorder/flv_demux.rs` 内 `#[cfg(test)] mod tests`

**Interfaces:**
- Consumes: 无
- Produces:
  ```rust
  pub enum Codec { Avc, Hevc }
  pub struct VideoSample { pub dts_ms: i64, pub cts_offset_ms: i32, pub keyframe: bool, pub data: Vec<u8> }
  pub struct AudioSample { pub dts_ms: i64, pub data: Vec<u8>, pub config: Option<Vec<u8>> }
  pub struct DemuxedTag { pub video: Option<VideoSample>, pub audio: Option<AudioSample> }
  pub fn demux_flv_tag(raw: &[u8]) -> Option<DemuxedTag>
  pub fn is_annexb_hevc(cfg: &[u8]) -> bool
  pub fn annexb_to_avcc(nal: &[u8]) -> Vec<u8>
  ```

- [ ] **Step 1: 写失败测试**

在 `flv_demux.rs` 底部新增：
```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_annexb_hevc_config() {
        // 虎牙 HEVC 的 FLV 视频配置是 Annex-B 起始码 00 00 00 01 + 40 01 (VPS NAL)
        let cfg = [0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01];
        assert!(is_annexb_hevc(&cfg));
        // 标准 AVC 配置是 AVCDecoderConfigurationRecord，首字节 0x01
        let avc = [0x01, 0x64, 0x00, 0x1f, 0xff];
        assert!(!is_annexb_hevc(&avc));
    }

    #[test]
    fn converts_annexb_to_length_prefixed() {
        // 两个 NAL：00 00 00 01 40 01 | 00 00 00 01 42 01
        let annexb = [0, 0, 0, 1, 0x40, 0x01, 0, 0, 0, 1, 0x42, 0x01];
        let avcc = annexb_to_avcc(&annexb);
        assert_eq!(avcc, vec![0, 0, 0, 2, 0x40, 0x01, 0, 0, 0, 2, 0x42, 0x01]);
    }

    #[test]
    fn demuxes_avc_keyframe_tag() {
        // 标准 FLV: type=9, AVCPacketType=1(nalu) 的 tag body
        let body = [0x17, 0x01, 0x00, 0x00, 0x00, 0x00, 0, 0, 0, 2, 0x65, 0x01];
        let tag = demux_flv_tag(&body).expect("tag parsed");
        let v = tag.video.expect("video sample");
        assert!(v.keyframe);
        assert_eq!(v.dts_ms, 0);
        assert_eq!(v.data, vec![0, 0, 0, 2, 0x65, 0x01]);
    }

    #[test]
    fn demuxes_audio_config_tag() {
        let body = [0xaf, 0x00, 0x12, 0x10];
        let tag = demux_flv_tag(&body).expect("tag parsed");
        let a = tag.audio.expect("audio sample");
        assert_eq!(a.config, Some(vec![0x12, 0x10]));
    }

    #[test]
    fn audio_nalu_tag_has_no_config() {
        // AACPacketType=1 表示 raw frame，不应被当作 config
        let body = [0xaf, 0x01, 0x21, 0x10, 0x05];
        let tag = demux_flv_tag(&body).expect("tag parsed");
        let a = tag.audio.expect("audio sample");
        assert!(a.config.is_none());
        assert_eq!(a.data, vec![0x21, 0x10, 0x05]);
    }

    #[test]
    fn video_cts_offset_is_sign_extended() {
        // CTS = 0xFFFFF0 = -16 (24-bit signed)
        let body = [0x27, 0x01, 0xFF, 0xFF, 0xF0, 0, 0, 0, 2, 0x41, 0x01];
        let tag = demux_flv_tag(&body).expect("tag parsed");
        assert_eq!(tag.video.expect("video").cts_offset_ms, -16);
    }

    #[test]
    fn rejects_truncated_tag() {
        let body = [0x17, 0x01];
        assert!(demux_flv_tag(&body).is_none());
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd crates/livehub-core && cargo test recorder::flv_demux 2>&1 | tail -20`
Expected: 编译失败，`demux_flv_tag not found` / `is_annexb_hevc not found`

- [ ] **Step 3: 实现 demux**

在 `flv_demux.rs` 实现上述类型与函数。要点如下（按 tag 类型分两条分支，**必须分别处理**）：

- `raw` 是 FLV tag 的 body（不含 11 字节 tag header）；`raw[0]` 高位 4bit 为 tag 类型（8 音频 / 9 视频），低 4bit 为编码格式。
- **视频分支（`raw[0]>>4 == 9`）**：`raw[1]` 为 AVCPacketType（0=config、1=nalu），`raw[2..5]` 为大端 **CTS 偏移**（有符号 24 位，需符号扩展），`raw[5..]` 为载荷。NAL 长度前缀为 4 字节大端。`keyframe = (raw[0]>>4 & 0x1) == 1`（帧类型 1 = 关键帧）。
- **音频分支（`raw[0]>>4 == 8`）**：`raw[1]` 为 **AACPacketType**（0=AudioSpecificConfig、1=raw AAC 帧），`raw[2..]` 为载荷。**不是** AVCPacketType，两个字段位置相同但语义不同，不可共用代码路径。
- `is_annexb_hevc` 判定：前 4 字节为 `00 00 00 01` 或前 3 字节为 `00 00 01`。
- `annexb_to_avcc` 逐个把起始码替换为 4 字节大端长度（长度不含起始码）。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd crates/livehub-core && cargo test recorder::flv_demux 2>&1 | tail -20`
Expected: `test result: ok`，5 个测试通过

- [ ] **Step 5: 提交**

```bash
git add crates/livehub-core/src/recorder crates/livehub-core/src/lib.rs
git commit -m "feat(core): add FLV demuxer with Annex-B HEVC recognition"
```

---

### Task 2: Rust 录制器 — fMP4 分片写入（muxide）

**Files:**
- Create: `crates/livehub-core/src/recorder/mp4_writer.rs`
- Modify: `crates/livehub-core/Cargo.toml`（新增 `muxide` 依赖，**精确版本锁定**）
- Test: `crates/livehub-core/src/recorder/mp4_writer.rs` 内 `#[cfg(test)] mod tests`

**选型说明（必读）**：使用 `muxide` 0.5.0 的 `fragmented::FragmentedMuxer`。它提供 `init_segment()`（ftyp+moov）与 `flush_segment()`（moof+mdat）两个原语，正是我们要的"边录边写、崩溃最多丢一分片"。**不要改用 `mp4` crate**——它只能写 moov 在结尾的普通 MP4，崩溃会全损。本文件是整个录制器对 muxide 的**唯一接缝**，将来换库只改这一个文件。

**Interfaces:**
- Consumes: Task 1 的 `VideoSample` / `AudioSample` / `Codec`
- Produces:
  ```rust
  pub struct VideoParams { pub width: u32, pub height: u32, pub timescale: u32,
                           pub sps: Vec<u8>, pub pps: Vec<u8>, pub vps: Option<Vec<u8>> }
  pub struct AudioParams { pub sample_rate: u32, pub channels: u16 }
  pub struct Mp4Writer;
  impl Mp4Writer {
      pub fn create(path: &Path, video: VideoParams, audio: Option<AudioParams>,
                    fragment_duration_ms: u32) -> io::Result<Self>;
      pub fn write_sample(&mut self, sample: &VideoSample) -> io::Result<()>;
      pub fn write_audio(&mut self, sample: &AudioSample) -> io::Result<()>;
      pub fn flush_if_ready(&mut self) -> io::Result<()>;
      pub fn bytes_written(&self) -> u64;          // 已落盘字节数，供 status/result 上报
      pub fn init_segment_bytes(&self) -> &[u8];   // 已写入的 init 字节，测试用
      pub fn finish(mut self) -> io::Result<()>;
  }
  ```

  **音频时间基**：`Mp4Writer` 内部保存 `sample_rate`（来自 `AudioParams`）。音频时间戳单位是**采样数**（`dts_ms * sample_rate / 1000`），与视频的 90000 时间基**不同**，两者不可共用换算函数。

**时间戳换算**：muxide 的时间戳以 `timescale` 为单位，FLV 给的是毫秒。写入前换算 `ts = dts_ms as u64 * timescale as u64 / 1000`；`pts = ts + (cts_offset_ms as i64 * timescale as i64 / 1000)`。`timescale` 取 90000（视频行业惯例），由 `VideoParams` 传入，**不写死**。

- [ ] **Step 1: 写失败测试**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn avc_params() -> VideoParams {
        VideoParams {
            width: 1920, height: 1080, timescale: 90000,
            sps: vec![0x67, 0x64, 0x00, 0x1f],
            pps: vec![0x68, 0xeb, 0xe3, 0xcb],
            vps: None,
        }
    }

    fn tmp_path(name: &str) -> std::path::PathBuf {
        // 不删除已有文件：用唯一文件名，避免与上次残留冲突
        let dir = std::env::temp_dir();
        dir.join(format!("livehub-{}-{}.mp4", name, std::process::id()))
    }

    #[test]
    fn init_segment_contains_ftyp_and_moov() {
        let path = tmp_path("init");
        let mut w = Mp4Writer::create(&path, avc_params(), None, 2000).unwrap();
        let init = w.init_segment_bytes();
        assert_eq!(&init[4..8], b"ftyp");
        assert!(init.windows(4).any(|x| x == b"moov"));
    }

    #[test]
    fn flush_produces_moof_and_mdat() {
        let path = tmp_path("frag");
        let mut w = Mp4Writer::create(&path, avc_params(), None, 2000).unwrap();
        for i in 0..5 {
            w.write_sample(&VideoSample {
                dts_ms: i * 40, cts_offset_ms: 0, keyframe: i == 0,
                data: vec![0, 0, 0, 2, 0x65, 0x01],
            }).unwrap();
        }
        w.flush_if_ready().unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.windows(4).any(|x| x == b"moof"));
        assert!(bytes.windows(4).any(|x| x == b"mdat"));
    }

    #[test]
    fn file_is_playable_before_finish() {
        let path = tmp_path("partial");
        let mut w = Mp4Writer::create(&path, avc_params(), None, 2000).unwrap();
        w.write_sample(&VideoSample {
            dts_ms: 0, cts_offset_ms: 0, keyframe: true,
            data: vec![0, 0, 0, 2, 0x65, 0x01],
        }).unwrap();
        w.flush_if_ready().unwrap();
        // 不调用 finish 直接读：init segment + 至少一个分片必须已落盘
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.windows(4).any(|x| x == b"ftyp"));
        assert!(bytes.windows(4).any(|x| x == b"moov"));
        assert!(bytes.windows(4).any(|x| x == b"moof"));
    }

    #[test]
    fn hevc_params_include_vps() {
        let mut p = avc_params();
        p.vps = Some(vec![0x40, 0x01, 0x0c, 0x01]);
        let path = tmp_path("hevc");
        let w = Mp4Writer::create(&path, p, None, 2000);
        assert!(w.is_ok(), "HEVC VPS 必须被接受");
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd crates/livehub-core && cargo test recorder::mp4_writer 2>&1 | tail -20`
Expected: 编译失败，`Mp4Writer not found`

- [ ] **Step 3: 实现 writer**

在 `Cargo.toml` 的 `[dependencies]` 加 `muxide = "=0.5.0"`（**必须精确锁定**，避免小版本改 API 导致构建突然失败）。

实现要点：

- `create`：用 `FragmentConfig { width, height, timescale, fragment_duration_ms, sps, pps, vps, av1_sequence_header: None, vp9_config: None }`；音频存在时配 `FragmentAudioConfig { codec, sample_rate, channels }`，用 `FragmentedMuxer::new_with_audio`，否则用 `FragmentedMuxer::new`。创建 `File` 后**立刻写入 init segment**（`muxer.init_segment()`），保证崩溃后文件仍有可解析的头部。
- `init_segment_bytes()`：返回创建时写入的 init 字节副本（测试用）。
- `write_sample`：换算 ts 后调 `muxer.write_video(pts, dts, data, is_sync)`。**注意 muxide 要求 `data` 是 4 字节长度前缀格式**，这正是 Task 1 `annexb_to_avcc` 的输出，直接传。
- `write_audio`：`muxer.write_audio(pts, dts, data)`，时间戳单位是音频采样数（`dts_ms * sample_rate / 1000`），`sample_rate` 从 `create` 时保存的 `AudioParams` 读取。
- `bytes_written`：维护累加器，每次 `write_all` 后加上写入长度并返回。
- `flush_if_ready`：`if muxer.ready_to_flush() { if let Some(seg) = muxer.flush_segment() { file.write_all(&seg)?; file.flush()?; } }`。
- `finish`：先 `flush_if_ready`，再 `file.sync_all()`。

**保底方案**：若 muxide 出现无法绕过的问题（如特定 HEVC 参数集不被接受），替换为 `mp4-atom` 手写封装；**只需重写本文件**，`session.rs` 与上游接口保持不变。


---

### Task 3: Rust 录制器 — 拉流、重连与任务生命周期

**Files:**
- Create: `crates/livehub-core/src/recorder/session.rs`
- Modify: `crates/livehub-core/src/recorder/mod.rs`
- Test: `crates/livehub-core/src/recorder/session.rs` 内 `#[cfg(test)] mod tests`

**Interfaces:**
- Consumes: Task 1 demux、Task 2 writer
- Produces:
  ```rust
  pub struct RecordOptions {
      pub id: String, pub url: String, pub fallback_url: Option<String>,
      pub referer: String, pub user_agent: String, pub cookie: Option<String>,
      pub output_dir: String, pub file_name: String,
  }
  pub struct RecordingResult {
      pub file_path: String, pub duration_ms: i64, pub bytes: u64,
      pub interrupted: bool, pub codec: String,
  }
  pub struct RecordingStatus {
      pub state: String,          // "recording" | "stopped" | "failed"
      pub duration_ms: i64, pub bytes: u64, pub last_error: Option<String>,
  }
  pub const MAX_RECONNECT_ATTEMPTS: u32 = 3;
  pub fn backoff_ms(attempt: u32) -> u64;   // 1000, 2000, 5000，超过上限取 5000
  pub const PART_MARKER: &str = "__rec.part";
  ```

  `RecordOptions` 必须提供 `part_path() -> PathBuf` 与 `final_path() -> PathBuf`：
  `part_path` = `output_dir/` + `file_name`（去掉结尾 `.mp4`）+ `__rec.part`；
  `final_path` = `output_dir/` + `file_name`。
  `cookie` 字段由主进程从 `liveSession.cookies.get({})` 按流 URL 域名过滤后拼成 `k=v; k=v` 传入，**不得留空**（见 Task 5）。

- [ ] **Step 1: 写失败测试**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_is_monotonic_and_capped() {
        assert_eq!(backoff_ms(0), 1000);
        assert_eq!(backoff_ms(1), 2000);
        assert_eq!(backoff_ms(2), 5000);
        assert_eq!(backoff_ms(9), 5000);
    }

    #[test]
    fn reconnect_attempts_capped_at_three() {
        assert_eq!(MAX_RECONNECT_ATTEMPTS, 3);
    }

    #[test]
    fn builds_part_file_path_from_options() {
        let opts = RecordOptions {
            id: "r1".into(), url: "https://x/y.flv".into(), fallback_url: None,
            referer: "https://live.douyu.com/".into(), user_agent: "UA".into(),
            cookie: None, output_dir: "/tmp/rec".into(), file_name: "a.mp4".into(),
        };
        // 恢复扫描只认 __rec.part 标记，避免误认领别的程序的 .part 文件
        assert!(opts.part_path().ends_with("a__rec.part"));
    }

    #[test]
    fn part_marker_is_distinctive() {
        assert_eq!(PART_MARKER, "__rec.part");
        assert!(!PART_MARKER.starts_with('.')); // 不是隐藏文件
    }

    #[test]
    fn builds_final_path_without_part_suffix() {
        let opts = RecordOptions {
            id: "r1".into(), url: "https://x/y.flv".into(), fallback_url: None,
            referer: "".into(), user_agent: "UA".into(), cookie: None,
            output_dir: "/tmp/rec".into(), file_name: "a.mp4".into(),
        };
        assert!(opts.final_path().ends_with("a.mp4"));
        assert!(!opts.final_path().ends_with(".part"));
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd crates/livehub-core && cargo test recorder::session 2>&1 | tail -20`
Expected: 编译失败，`RecordOptions not found`

- [ ] **Step 3: 实现 session**

加依赖 `tokio = { version = "1", features = ["rt-multi-thread", "macros", "sync", "time"] }`、`reqwest = { version = "0.12", default-features = false, features = ["stream", "rustls-tls"] }`、`bytes`。会话结构：`RecordOptions` 提供 `part_path()`（见 Interfaces：`file_name` 去掉结尾 `.mp4` 后加 `__rec.part`）与 `final_path()`。拉流循环：reqwest GET 带 `Referer`/`User-Agent`/`Cookie` 头 → 逐字节累积成 FLV buffer → 跳 9 字节文件头 + 4 字节 PreviousTagSize → 循环读 tag header(11B) 与 body → 调 `demux_flv_tag` → 写 writer。首个视频 config tag 决定 codec 与参数集（SPS/PPS/VPS、宽高），据此构造 `VideoParams` 并创建 `Mp4Writer`；音频 config tag 构造 `AudioParams`。**注意**：`Mp4Writer::create` 需要先知道视频参数，因此必须**先拿到视频 config tag 才能建 writer**，此前到达的音频 config 先缓存。断流或 HTTP 非 2xx 时按 `backoff_ms` 重试，累计 `MAX_RECONNECT_ATTEMPTS` 次即收尾并置 `interrupted = true`。停止由 `AtomicBool` 信号触发，收到后 `finish()` 并 rename `.part` → 正式名。

写入失败（磁盘满、目录不可写、权限错误）时的行为固定为：**立即停止拉流，保留已写内容**，调 `finish()` 让文件结构完整，然后 rename `.part` → 正式名，并在 `RecordingResult` 中置 `interrupted = true`、`last_error` 记录 `io::Error` 文本。绝不允许删除已写的半成品，也绝不允许静默忽略写入错误。目录在创建时不可写（`Mp4Writer::create` 或 `create_dir_all` 失败）则 `startRecording` 直接返回错误，不产生任何 `.part` 文件。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd crates/livehub-core && cargo test recorder::session 2>&1 | tail -20`
Expected: `test result: ok`

- [ ] **Step 5: 写端到端回放集成测试（默认 ignore）**

先在本模块内定义辅助函数（**它们是本任务的产物，不是既有代码**）。

**关键约束：reqwest 不支持 file:// 协议**，所以集成测试不走 HTTP，而是把 fixture 字节直接喂给「demux → writer」纯函数链路：
```rust
fn fixture_path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.flv")
}

/// 把 FLV 字节流完整 demux 并写入 MP4，返回 (输出路径, 已写样本数)。不经过网络。
fn mux_flv_bytes(flv: &[u8], out: &Path) -> std::io::Result<(std::path::PathBuf, usize)> {
    // 跳过 9 字节 FLV 文件头 + 4 字节 PreviousTagSize，循环读 tag；
    // 首个视频 config tag 建 writer，随后逐 tag 写入；结束调用 finish。
}
```
fixture 是 `crates/livehub-core/tests/fixtures/sample.flv`（一段 3–5 秒的真实平台 FLV，需人工准备并在提交说明中注明来源）。

**必须准备两份 fixture 并分别跑通**：
1. `sample.flv` — 普通 AVC FLV（斗鱼或 B站）
2. `sample-hevc.flv` — **虎牙 Annex-B HEVC FLV**，同样按上面的断言跑一遍，文件名用 `records_huya_hevc_fixture_end_to_end`。

虎牙 HEVC 的**参数集是否随每个关键帧重复携带**我们尚无实测数据。若这份 fixture 跑不通，则第一版**不支持虎牙 HEVC 录制**：Task 7 中检测到 HEVC 源时必须直接提示「当前为 HEVC 源，暂不支持录制」并拒绝开始，不得录出无法播放的文件。

断言测试：
```rust
#[test]
#[ignore = "needs local fixture; run with: cargo test -- --ignored"]
fn records_real_flv_fixture_end_to_end() {
    let dir = std::env::temp_dir().join(format!("livehub-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("e2e.mp4");
    let flv = std::fs::read(fixture_path()).expect("fixture 缺失：需人工放 tests/fixtures/sample.flv");
    let (path, samples) = mux_flv_bytes(&flv, &out).unwrap();

    assert!(samples > 0, "fixture 中未解析出任何样本");
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(&bytes[4..8], b"ftyp");
    assert!(bytes.windows(4).any(|w| w == b"moov"));
    assert!(bytes.windows(4).any(|w| w == b"moof"));
}
```

- [ ] **Step 6: 运行集成测试**

Run: `cd crates/livehub-core && cargo test -- --ignored 2>&1 | tail -20`
Expected: `test result: ok`。若失败，**本任务不完成**——说明 demux 或封装在真实流上不成立。

- [ ] **Step 7: 提交**

```bash
git add crates/livehub-core/src/recorder crates/livehub-core/Cargo.toml crates/livehub-core/Cargo.lock
git commit -m "feat(core): add recording session with reconnect and part-file lifecycle"
```

---

### Task 4: Rust 录制器 — napi 导出与崩溃恢复扫描

**Files:**
- Modify: `crates/livehub-core/src/recorder/mod.rs`（napi 函数）
- Modify: `crates/livehub-core/src/lib.rs`
- Test: `crates/livehub-core/src/recorder/mod.rs` 内 `#[cfg(test)] mod tests`

**Interfaces:**
- Consumes: Task 3 的 `RecordOptions` / `RecordingResult` / `RecordingStatus`
- Produces（napi，全部同步）:
  ```ts
  startRecording(opts: RecordOptionsJs): string
  stopRecording(id: string): void                        // 立即返回，收尾在后台
  awaitRecordingFinalized(id: string, timeoutMs?: number): RecordingResultJs | null
  isRecordingActive(id: string): boolean
  getRecordingStatus(id: string): RecordingStatusJs
  recoverPendingRecordings(dir: string): PendingRecordingJs[]
  ```
  其中 `RecordingResultJs = { filePath, durationMs, bytes, interrupted, codec }`，`PendingRecordingJs = { filePath, sizeBytes }`，`RecordingStatusJs = { state, durationMs, bytes, lastError }`。**共六个函数**（后两个由 Q4 引入）。

- [ ] **Step 1: 写失败测试**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recover_promotes_part_files_with_marker() {
        let dir = std::env::temp_dir().join(format!("livehub-recover-a-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 必须带 __rec.part 标记才会被认领
        let part = dir.join("douyu_x_20261210_100012__rec.part");
        std::fs::write(&part, b"fake").unwrap();

        let found = recover_pending_sync(dir.to_str().unwrap());
        assert_eq!(found.len(), 1);
        assert!(found[0].file_path.ends_with("douyu_x_20261210_100012.mp4"));
        assert!(dir.join("douyu_x_20261210_100012.mp4").exists());
        assert!(!part.exists());
    }

    #[test]
    fn recover_ignores_part_files_without_marker() {
        let dir = std::env::temp_dir().join(format!("livehub-recover-d-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 别的程序留下的 .part，不应被认领
        std::fs::write(dir.join("other-program.mp4.part"), b"x").unwrap();
        assert!(recover_pending_sync(dir.to_str().unwrap()).is_empty());
        assert!(dir.join("other-program.mp4.part").exists());
    }

    #[test]
    fn recover_skips_renamed_targets_that_already_exist() {
        let dir = std::env::temp_dir().join(format!("livehub-recover-b-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("b.mp4"), b"real").unwrap();
        std::fs::write(dir.join("b__rec.part"), b"stale").unwrap();

        recover_pending_sync(dir.to_str().unwrap());
        // 已存在的正式文件不能被覆盖
        assert_eq!(std::fs::read(dir.join("b.mp4")).unwrap(), b"real");
    }

    #[test]
    fn recover_ignores_non_part_files() {
        let dir = std::env::temp_dir().join(format!("livehub-recover-c-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("c.mp4"), b"done").unwrap();
        assert!(recover_pending_sync(dir.to_str().unwrap()).is_empty());
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd crates/livehub-core && cargo test recorder::tests::recover 2>&1 | tail -20`
Expected: 编译失败，`recover_pending_sync not found`

- [ ] **Step 3: 实现 napi 导出与扫描**

用 `#[napi(object)]` 定义 `RecordOptionsJs` / `RecordingResultJs` / `RecordingStatusJs` / `PendingRecordingJs`，用 `#[napi]` 标注**六个**导出函数（start / stop / awaitFinalized / isActive / status / recoverPending）。`stopRecording` 只发信号不阻塞；`awaitRecordingFinalized` 内部阻塞等待（带超时）并返回最终结果。内部持有一个全局 `static SESSIONS: Mutex<HashMap<String, SessionHandle>>`。`recover_pending_sync(dir)` 遍历目录下 `*.mp4.part`，若同名正式文件已存在则跳过（不覆盖），否则 rename，返回 `{ filePath: 正式路径, sizeBytes }`。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd crates/livehub-core && cargo test 2>&1 | tail -20`
Expected: `test result: ok`，全部测试通过

- [ ] **Step 5: 提交**

```bash
git add crates/livehub-core
git commit -m "feat(core): expose recording napi API and crash recovery scan"
```

---

### Task 5: 主进程 recorder-manager 与类型契约

**Files:**
- Create: `src/shared/recorder.ts`
- Create: `src/main/recorder-manager.ts`
- Modify: `src/shared/types.ts`（`AppSettings` 加字段、`LiveHubAPI` 加方法、新增录制类型）
- Modify: `src/main/native-core.ts`（`LiveHubNativeBinding` 加四个方法）
- Test: `tests/recorder-manager.test.cjs`

**Interfaces:**
- Consumes: Task 4 的 napi 四函数
- Produces:
  ```ts
  // src/shared/recorder.ts
  export interface RecordingInfo { paneUid: string; recordingId: string; startedAt: number; state: 'recording' | 'stopped' | 'failed'; }
  export interface RecordingStopResult { filePath: string; durationMs: number; bytes: number; interrupted: boolean; codec: 'avc' | 'hevc'; }
  export function buildRecordingFileName(platform: string, title: string, at: Date): string
  export function sanitizeFileNamePart(raw: string): string
  export function resolveRecordDir(configured: string | undefined, videosDir: string): string

  // src/shared/types.ts（Task 6 引用的类型，必须在此定义）
  export interface StartRecordingInput {
    paneUid: string; platform: PlatformId; title: string;
    url: string; fallbackUrl?: string; referer?: string;
    qualityId?: string;           // 开始录制时锁定的画质
  }
  export type StartRecordingResult =
    | { ok: true; recordingId: string; filePath: string }
    | { ok: false; error: string };
  export interface PendingRecording { filePath: string; sizeBytes: number }
  ```

- [ ] **Step 1: 写失败测试**

`tests/recorder-manager.test.cjs`：
```js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildRecordingFileName, sanitizeFileNamePart, resolveRecordDir } = require('../dist-electron/shared/recorder.js');

test('sanitize strips path separators and reserved chars', () => {
  assert.equal(sanitizeFileNamePart('a/b\\c:d*e?f'), 'a_b_c_d_e_f');
  assert.equal(sanitizeFileNamePart('  '), '未命名');
});

test('filename includes platform, title and timestamp', () => {
  const name = buildRecordingFileName('douyu', '某个主播', new Date(2026, 11, 10, 10, 0, 12));
  assert.equal(name, 'douyu_某个主播_20261210_100012.mp4');
});

test('filename falls back when title empty', () => {
  const name = buildRecordingFileName('huya', '', new Date(2026, 11, 10, 10, 0, 12));
  assert.equal(name, 'huya_未命名_20261210_100012.mp4');
});

test('record dir falls back to videos subdir', () => {
  assert.equal(resolveRecordDir(undefined, '/Users/x/Videos'), '/Users/x/Videos/Your Own Live Recordings');
  assert.equal(resolveRecordDir('', '/Users/x/Videos'), '/Users/x/Videos/Your Own Live Recordings');
  assert.equal(resolveRecordDir('/rec', '/Users/x/Videos'), '/rec');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module '../dist-electron/shared/recorder.js'`

- [ ] **Step 3: 实现 shared/recorder.ts、recorder-manager.ts 与类型**

`src/shared/recorder.ts` 是**渲染进程也会引用**的模块，**禁止 import `node:path` 或任何 Node 内置模块**；路径拼接一律用字符串或 `URL`。

`src/shared/recorder.ts` 实现上述三个纯函数：`sanitizeFileNamePart` 把 `/ \\ : * ? " < > |` 替换为 `_`，去掉首尾空白与尾部点；空则返回 `未命名`。`buildRecordingFileName` 拼 `${platform}_${title}_${yyyyMMdd}_${HHmmss}.mp4`。`resolveRecordDir` 空值回退到 `${videosDir}/Your Own Live Recordings`（用字符串拼接，分隔符统一用 `/`，不使用 `path.join`）。

**Cookie 注入（必做，不可选）**：`recorder-manager` 在调 napi 前，用 `session.fromPartition(LIVEHUB_PARTITION).cookies.get({})` 取全部 cookie，按流 URL 的 host 的**可注册域**过滤（例如 `live.douyin.com` 取 `douyin.com` 及其子域），拼成 `k=v; k=v` 写入 `RecordOptions.cookie`。过滤为空时传空串，不得传 undefined。理由是 Rust 的 HTTP 栈不经过 `webRequest.onBeforeSendHeaders`，B站/抖音/小红书的防盗链与登录态全都依赖 Cookie。

`src/main/recorder-manager.ts`：用 `Map<string /* paneUid */, { recordingId, startedAt, platform, title }>` 维护映射。`startPaneRecording(input)` 计算文件名（存在同名 `.mp4` 或 `*__rec.part` 时，在扩展名前追加 `_2`、`_3`）、mkdir 目录，调 `getNativeCore().startRecording(...)`；核心缺失时返回 `{ ok: false, error: '未检测到 Rust 原生核心' }`。`stopPaneRecording(paneUid)` 调 `stopRecording` 并清理映射。`recoverPendingRecordings()` 在启动时调用一次。

`AppSettings` 新增可选字段：`recordDir?: string`、`recordQualityMode?: string`（`'follow'` 或具体质量 id）、`recordDiskWarnGb?: number`。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm test 2>&1 | tail -20`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/shared/recorder.ts src/main/recorder-manager.ts src/shared/types.ts src/main/native-core.ts tests/recorder-manager.test.cjs
git commit -m "feat(main): add recorder manager with filename and directory resolution"
```

---

### Task 6: IPC、preload 与启动期崩溃恢复

**Files:**
- Modify: `src/main/main.ts`（注册 5 个 IPC 与启动恢复）
- Modify: `src/main/preload.ts`

**Interfaces:**
- Consumes: Task 5 的 `recorder-manager`
- Produces（`LiveHubAPI` 新增）:
  ```ts
  startRecording(input: StartRecordingInput): Promise<StartRecordingResult>
  stopRecording(paneUid: string): Promise<{ accepted: true }>   // 立即返回，收尾在后台完成
  awaitRecordingFinalized(paneUid: string, timeoutMs?: number): Promise<RecordingStopResult | null>
  getRecordingStatus(paneUid: string): Promise<RecordingInfo | null>
  openRecordingDir(): Promise<boolean>
  getPendingRecordingRecovery(): Promise<PendingRecording[]>
  ```

- [ ] **Step 1: 写失败测试**

在 `tests/recorder-manager.test.cjs` 追加：
```js
test('preload exposes recording api names', () => {
  const src = require('node:fs').readFileSync('src/main/preload.ts', 'utf8');
  for (const name of ['startRecording', 'stopRecording', 'getRecordingStatus', 'openRecordingDir']) {
    assert.ok(src.includes(name), `preload missing ${name}`);
  }
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm test 2>&1 | tail -20`
Expected: FAIL，`preload missing startRecording`

- [ ] **Step 3: 实现 IPC 与 preload**

`main.ts` 注册：`livehub:recorder-start` / `-stop` / `-status` / `-open-dir` / `-pending-recovery`。`-open-dir` 用 `shell.openPath` 打开保存目录（目录不存在则先 mkdir）。启动时在 `app.whenReady` 之后调用一次 `recoverPendingRecordings()`，把结果缓存供渲染进程查询。`preload.ts` 在 `api` 对象中按上方签名补齐五个方法。

**停止录制的非阻塞契约（Q4）**：napi 的 `stopRecording` 必须**立即返回**，把「finish + fsync + rename」放到 tokio 后台任务里完成。

- Rust 侧额外暴露 `isRecordingActive(id) -> bool` 与 `awaitRecordingFinalized(id, timeout_ms) -> Option<RecordingResult>`；
- 主进程 `stopPaneRecording(paneUid)` 调 napi stop 后**不等待**，把 pane 标记为 `stopping`；
- IPC `livehub:recorder-await` 暴露 `awaitRecordingFinalized`，供渲染进程在用户点「停止」后异步拿结果、显示「已保存到 …」；
- 录制中的计时轮询本来就在跑，用它顺带刷新 `stopping → stopped`，界面不会卡。

**退出路径（必做）**：`main.ts` 已有 `app.on('before-quit')` 走 `shutdownAndExit()`（`main.ts:2571`）。在该函数内、退出之前，必须先调用 `recorderManager.stopAllSync()`：对所有进行中的录制发停止信号并等待收尾完成（上限 5 秒），保证退出时文件被 rename 成正式名而非留下 `.part`。超时则放弃等待、继续退出（下次启动由恢复扫描兜底）。

`recorderManager.stopAllSync()` 的签名：`stopAllSync(timeoutMs = 5000): Promise<{ stopped: number; timedOut: boolean }>`。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm test 2>&1 | tail -20`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/main/main.ts src/main/preload.ts tests/recorder-manager.test.cjs
git commit -m "feat(main): wire recording IPC and startup crash recovery"
```

---

### Task 7: 分屏录制按钮与换台确认

**Files:**
- Modify: `src/renderer/components/LivePane.tsx`（工具栏按钮与计时）
- Modify: `src/renderer/App.tsx`（换台/关闭时拦截确认、恢复提示）
- Modify: `src/renderer/styles/player.css`（录制中高亮样式，跟随既有工具栏按钮样式）

**Interfaces:**
- Consumes: Task 6 的 preload 方法
- Produces: 无（末端 UI）

- [ ] **Step 1: 写失败测试**

在 `tests/recorder-manager.test.cjs` 追加：
```js
test('LivePane renders a recording toggle', () => {
  const src = require('node:fs').readFileSync('src/renderer/components/LivePane.tsx', 'utf8');
  assert.ok(src.includes('开始录制') || src.includes('停止录制'));
  assert.ok(src.includes('startRecording'));
});

test('quality change is blocked while recording', () => {
  const src = require('node:fs').readFileSync('src/renderer/components/LivePane.tsx', 'utf8');
  assert.ok(src.includes('录制中') && src.includes('画质已锁定'));
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm test 2>&1 | tail -20`
Expected: FAIL，assert 不成立

- [ ] **Step 3: 实现按钮与确认流程**

在 `LivePane` 的 `pane-toolbar-right` 区域加录制按钮（放在截图按钮旁）：未录制时 title 为「开始录制该分屏的纯净流」，录制中 title 为「停止录制（已录 mm:ss）」，并加高亮 class。点击调 `startRecording` / `stopRecording`，成功后用 `DirectPlayer` 既有 `showHud` 提示文件路径（`showHud` 定义在 `DirectPlayer.tsx`，`LivePane` 通过其现有回调取用）。

**录制跟随的边界（钉死）**：
- **同一主播的源变化**（CDN 切换、播放器降级到**备用 FLV 地址**）→ **录制跟随**，继续写同一文件。
- **播放器降级到 HLS（m3u8）时 → 录制跟随不了**：本版本 demuxer 只认 FLV。此时必须**明确停止录制并报错**（`last_error = "当前源为 HLS，暂不支持录制"`），收尾成可播文件，UI 提示「当前源已切换为 HLS，录制已停止」。**禁止静默丢弃或写出坏文件**。检查点：`DirectPlayer` 里 `rawTargetUrl` 一旦指向 `.m3u8`，录制必须已停止。
- **换主播（换台）、关闭分屏、清空分屏**→ **停止录制**，且先弹确认。用户确认后停录、等收尾完成，再执行换台；用户取消则不换台、录制继续。
- **录制过程中手动改该分屏画质** → **不跟随，录制画质锁定在开始录制那一刻**，UI 提示「录制中，画质已锁定为 X」。

`App` 在换台、关闭分屏的处理入口检查该 `paneUid` 是否在录制，若是先弹确认（复用现有 `ConfirmDialog`），确认后才停录并继续换台。启动后查询 `getPendingRecordingRecovery`，有结果时提示「已恢复 N 个未完成的录制」。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm test 2>&1 | tail -20`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/renderer tests/recorder-manager.test.cjs
git commit -m "feat(ui): add pane recording toggle with switch-away confirmation"
```

---

### Task 8: 设置项 — 录制目录与录制画质

**Files:**
- Modify: `src/renderer/components/TopBar.tsx` 或现有设置弹窗（放置录制设置区）
- Modify: `src/renderer/App.tsx`（设置读写）
- Modify: `src/shared/types.ts`（已加字段，此处接 UI）

**Interfaces:**
- Consumes: Task 6 的 `openRecordingDir`
- Produces: 无

- [ ] **Step 1: 写失败测试**

设置 UI 的纯逻辑抽到 `src/shared/recorder-settings.ts`，测试针对该模块（不针对 JSX 文件做字符串匹配）：
```js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyRecordSetting, RECORD_SETTING_DEFAULTS } = require('../dist-electron/shared/recorder-settings.js');

test('defaults are follow-quality and 20GB warn', () => {
  assert.equal(RECORD_SETTING_DEFAULTS.recordQualityMode, 'follow');
  assert.equal(RECORD_SETTING_DEFAULTS.recordDiskWarnGb, 20);
  assert.equal(RECORD_SETTING_DEFAULTS.recordDir, undefined);
});

test('setting a directory persists and trims', () => {
  const next = applyRecordSetting({}, { key: 'recordDir', value: '  /Users/x/rec  ' });
  assert.equal(next.recordDir, '/Users/x/rec');
});

test('empty directory clears back to default', () => {
  const next = applyRecordSetting({ recordDir: '/rec' }, { key: 'recordDir', value: '   ' });
  assert.equal(next.recordDir, undefined);
});

test('invalid disk warn falls back to default', () => {
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: -5 }).recordDiskWarnGb, 20);
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: 'abc' }).recordDiskWarnGb, 20);
});

test('quality mode accepts follow or a concrete id', () => {
  assert.equal(applyRecordSetting({}, { key: 'recordQualityMode', value: 'follow' }).recordQualityMode, 'follow');
  assert.equal(applyRecordSetting({}, { key: 'recordQualityMode', value: 'blue' }).recordQualityMode, 'blue');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm test 2>&1 | tail -20`
Expected: FAIL，`Cannot find module '../dist-electron/shared/recorder-settings.js'`

- [ ] **Step 3: 实现设置逻辑与 UI**

Create `src/shared/recorder-settings.ts`：导出 `RECORD_SETTING_DEFAULTS` 与 `applyRecordSetting(settings, { key, value })`，返回新的 `AppSettings` 片段（纯函数，不依赖 Node API，渲染进程可直接用）。校验规则：`recordDir` 去首尾空白、空串视为清除（`undefined`）；`recordDiskWarnGb` 必须是正数，否则回退 20；`recordQualityMode` 接受 `'follow'` 或非空字符串。

设置 UI 增加三项并接 `applyRecordSetting`：保存目录（文本框 + 「打开文件夹」按钮，调 `openRecordingDir`）、录制画质（下拉：`跟随当前画质` 默认 / 各平台清晰度项）、占用提示阈值（数字输入，默认 20 GB）。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm test 2>&1 | tail -20`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/renderer src/shared/types.ts tests/recorder-manager.test.cjs
git commit -m "feat(ui): add recording settings for directory and quality"
```

---

### Task 9: 端到端验收与文档

**Files:**
- Modify: `README.md`（功能列表加录制）
- Modify: `docs/adr/0003-recording-via-rust-native-core.md`（若实现与原假设偏离则更新）

- [ ] **Step 1: 全量构建与测试**

Run: `pnpm build && pnpm test`
Expected: 构建成功，测试全部 PASS

- [ ] **Step 2: 手动验收（按 Spec 验收清单逐条执行）**

1. 虎牙、斗鱼、B站各录 ≥ 10 分钟，停止后用 PotPlayer 打开，时长与实际一致。
2. 录制期间播放不卡顿、主界面可正常操作。
3. 录制中强制结束进程，重启后提示恢复，文件可播放且内容到崩溃前。
4. 虎牙 HEVC 源录制完成后可播放。
5. 录制中主播断流，重连后仍为单文件且连续。
6. 换台时弹确认；确认后录制停止且文件完整。
7. **不支持场景的失败方式**：录制中播放器降级到 HLS —— 录制停止并提示，已录部分可播；HEVC 源（若 fixture 未跑通）—— 拒绝开始并提示；把录制目录设为不可写目录 —— 开始时报错，不产生任何半成品文件。
8. **多分屏**：两路同时录制，其中一路断流，另一路不受影响。

- [ ] **Step 3: 记录实测结果**

把每条验收的实测数据（平台、码率、文件大小、时长、是否通过）追加到设计文档的「验收」小节末尾。

- [ ] **Step 4: 提交**

```bash
git add README.md docs
git commit -m "docs: document pane recording feature and acceptance results"
```
