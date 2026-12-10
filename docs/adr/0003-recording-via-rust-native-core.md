# 录制走原生 Rust 实现，而非 canvas 重编码或 ffmpeg 子进程

录制需求是"把分屏正在播的那一路纯净原画流原样存下来给用户回看"。三条路都试算过：渲染进程 canvas + MediaRecorder 需要全程实时重编码，CPU 占用高且丢失原画码率；派生 ffmpeg 子进程最省事，但要随包分发数十 MB 二进制并维护多平台构建；最终选择在既有 `crates/livehub-core` 内用 Rust 实现拉流、demux、封装与写盘，napi 只暴露 start / stop / status。

录制落盘格式为 fragmented MP4，边录边写分片：普通 MP4 需在停止时补写索引头，进程异常即全损，与"崩溃后仍可回看"相冲突。不做转码，HEVC 原样写入——本项目只服务回看，用户使用 PotPlayer 播放，引入 ffmpeg 不划算。

**Consequences**：录制跟随只覆盖「同一主播的源变化」，换主播必须停录并确认；录制过程中手动切换画质不跟随，画质在开始录制时锁定。必须自行实现 FLV → fMP4 封装，并且要单独处理虎牙 Annex-B 裸 HEVC（非标准 FLV）的 demux 与 AVCC 转换，这是本功能的主要工作量。Rust 侧走独立 HTTP 栈，浏览器侧的 `webRequest.onBeforeSendHeaders` 防盗链注入不生效，请求头必须自行携带。

**Considered Options**：canvas + MediaRecorder（被画质与 CPU 代价否决）；ffmpeg 子进程 `-c copy`（被分发体积与多平台构建成本否决）。

fMP4 封装库选型：`mp4` crate（只能写 moov 在末尾的普通 MP4，崩溃全损）；`fmp4` crate（不存在）；`mp4box`（只能解析分片文件，无写入能力）；`mp4-atom`（仅盒子编解码，封装需手写）。最终选 `muxide` 0.5.0——原生 `FragmentedMuxer`，直接提供 `init_segment()` / `flush_segment()`，支持 H.264/H.265 参数集并处理 hvcC。该库较新（个人维护），故把 muxide 的调用收敛在 `mp4_writer.rs` 一个文件内作为接缝，必要时可整体替换而不影响 session 层。
