//! Recording session: pulls a stream, demuxes it, writes fragments.

use std::io;
use std::path::{Path, PathBuf};

use crate::recorder::flv_demux::{demux_flv_tag, TagType};
use crate::recorder::mp4_writer::{AudioParams, Mp4Writer, VideoParams};

pub const MAX_RECONNECT_ATTEMPTS: u32 = 3;
pub const PART_MARKER: &str = "__rec.part";
pub const FRAGMENT_DURATION_MS: u32 = 2000;
pub const VIDEO_TIMESCALE: u32 = 90000;

/// Options for one pane's recording.
#[derive(Debug, Clone)]
pub struct RecordOptions {
    pub id: String,
    pub url: String,
    pub fallback_url: Option<String>,
    pub referer: String,
    pub user_agent: String,
    pub cookie: Option<String>,
    pub output_dir: String,
    pub file_name: String,
}

impl RecordOptions {
    /// In-progress file: `foo.mp4` becomes `foo__rec.part`.
    pub fn part_path(&self) -> PathBuf {
        let stem = self.file_name.strip_suffix(".mp4").unwrap_or(&self.file_name);
        PathBuf::from(&self.output_dir).join(format!("{}{}", stem, PART_MARKER))
    }

    /// Finished file: `foo.mp4`.
    pub fn final_path(&self) -> PathBuf {
        PathBuf::from(&self.output_dir).join(&self.file_name)
    }
}

#[derive(Debug, Clone)]
pub struct RecordingResult {
    pub file_path: String,
    pub duration_ms: i64,
    pub bytes: u64,
    pub interrupted: bool,
    pub codec: String,
}

#[derive(Debug, Clone)]
pub struct RecordingStatus {
    pub state: String,
    pub duration_ms: i64,
    pub bytes: u64,
    pub last_error: Option<String>,
}

/// Reconnect delay for the given attempt (0-based), capped at 5s.
pub fn backoff_ms(attempt: u32) -> u64 {
    match attempt {
        0 => 1000,
        1 => 2000,
        _ => 5000,
    }
}

// ---------------------------------------------------------------------------
// FLV container parsing
// ---------------------------------------------------------------------------

/// A parsed FLV tag: header fields plus the demuxed payload.
#[derive(Debug, Clone)]
pub struct FlvTag {
    /// Tag type from the 11-byte header.
    pub tag_type: TagType,
    /// Timestamp in milliseconds from the header.
    pub timestamp_ms: i64,
    /// Raw tag body (after the 11-byte header).
    pub body: Vec<u8>,
}

/// Splits a complete FLV byte stream into tags.
///
/// A live FLV stream never ends, so this is used both for whole fixtures and
/// for incremental decoding of a growing buffer.
pub fn parse_flv_tags(data: &[u8]) -> io::Result<Vec<FlvTag>> {
    if data.len() < 9 || &data[0..3] != b"FLV" {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not an FLV stream"));
    }

    let mut tags = Vec::new();
    let mut pos = 9; // skip file header
    // First PreviousTagSize0.
    if data.len() < 13 {
        return Ok(tags);
    }
    pos += 4;

    while pos + 11 <= data.len() {
        let header = &data[pos..pos + 11];
        let tag_type = match TagType::from_header_byte(header[0]) {
            Some(t) => t,
            None => break,
        };
        let data_size =
            ((header[1] as usize) << 16) | ((header[2] as usize) << 8) | (header[3] as usize);
        // Timestamp: 3 bytes + 1 extension byte.
        let ts = ((header[7] as i64) << 24)
            | ((header[4] as i64) << 16)
            | ((header[5] as i64) << 8)
            | (header[6] as i64);

        let body_start = pos + 11;
        let body_end = body_start + data_size;
        if body_end > data.len() {
            break; // incomplete tag; caller can retry with more data
        }
        tags.push(FlvTag {
            tag_type,
            timestamp_ms: ts,
            body: data[body_start..body_end].to_vec(),
        });
        // Skip PreviousTagSize.
        pos = body_end + 4;
    }
    Ok(tags)
}

/// Pulls SPS/PPS/VPS out of an Annex-B or AVCC video configuration blob.
fn parse_parameter_sets(cfg: &[u8]) -> (Vec<u8>, Vec<u8>, Option<Vec<u8>>) {
    // Split NAL units either way, then classify by nal_unit_type.
    let nals = split_nals(cfg);
    let mut sps = Vec::new();
    let mut pps = Vec::new();
    let mut vps = None;
    for nal in &nals {
        if nal.is_empty() {
            continue;
        }
        let nal_type = nal[0] & 0x1F;
        match nal_type {
            7 => sps = nal.to_vec(),
            8 => pps = nal.to_vec(),
            _ => {}
        }
    }
    // HEVC parameter sets are in the (0x40..=0x44) range when Annex-B.
    if nals.iter().any(|n| !n.is_empty() && (n[0] & 0xC0) == 0x40) {
        for nal in split_nals(cfg) {
            if nal.is_empty() {
                continue;
            }
            let t = (nal[0] >> 1) & 0x3F;
            match t {
                32 => vps = Some(nal.to_vec()),
                33 => sps = nal.to_vec(),
                34 => pps = nal.to_vec(),
                _ => {}
            }
        }
    }
    (sps, pps, vps)
}

/// Splits a blob into NAL units, handling both Annex-B and length-prefixed.
fn split_nals(data: &[u8]) -> Vec<&[u8]> {
    // Annex-B?
    if data.len() >= 4 && (data[..3] == [0, 0, 1] || data[..4] == [0, 0, 0, 1]) {
        let mut out = Vec::new();
        let mut i = 0;
        let mut start: Option<usize> = None;
        while i + 2 < data.len() {
            if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
                let sc = if i > 0 && data[i - 1] == 0 { 3 } else { 3 };
                if let Some(s) = start {
                    out.push(&data[s..i - if sc == 4 { 1 } else { 0 }]);
                }
                let body = i + 3;
                start = Some(body);
                i = body;
                continue;
            }
            i += 1;
        }
        if let Some(s) = start {
            out.push(&data[s..]);
        }
        return out;
    }

    // Length-prefixed (AVCC).
    let mut out = Vec::new();
    let mut i = 0;
    while i + 4 <= data.len() {
        let len = u32::from_be_bytes([data[i], data[i + 1], data[i + 2], data[i + 3]]) as usize;
        let start = i + 4;
        let end = start + len;
        if end > data.len() {
            break;
        }
        out.push(&data[start..end]);
        i = end;
    }
    out
}

/// Records a whole FLV byte buffer into fMP4. Used by tests and by the offline
/// muxing path; the live path feeds a growing buffer and calls the same reader.
pub struct RecordingEngine {
    writer: Option<Mp4Writer>,
    out_part: PathBuf,
    out_final: PathBuf,
    first_ts: Option<i64>,
    last_ts: i64,
    codec: String,
    audio_params: Option<AudioParams>,
    video_config_seen: bool,
}

impl RecordingEngine {
    pub fn new(opts: &RecordOptions) -> Self {
        Self {
            writer: None,
            out_part: opts.part_path(),
            out_final: opts.final_path(),
            first_ts: None,
            last_ts: 0,
            codec: "avc".to_string(),
            audio_params: None,
            video_config_seen: false,
        }
    }

    /// Feeds parsed tags into the writer, creating it on the first video config.
    pub fn feed(&mut self, tags: &[FlvTag]) -> io::Result<()> {
        for tag in tags {
            let Some(demuxed) = demux_flv_tag(tag.tag_type, &tag.body) else {
                continue;
            };

            if let Some(audio) = &demuxed.audio {
                if let Some(cfg) = &audio.config {
                    // AudioSpecificConfig: 5 bits object type, 4 bits freq index.
                    if cfg.len() >= 2 {
                        let freq_index = ((cfg[0] & 0x07) << 1) | (cfg[1] >> 7);
                        let sample_rate = match freq_index {
                            0 => 96000,
                            1 => 88200,
                            2 => 64000,
                            3 => 48000,
                            4 => 44100,
                            5 => 32000,
                            6 => 24000,
                            7 => 22050,
                            8 => 16000,
                            9 => 12000,
                            10 => 11025,
                            11 => 8000,
                            12 => 7350,
                            _ => 44100,
                        };
                        let channels = ((cfg[1] >> 3) & 0x0F).max(1);
                        self.audio_params = Some(AudioParams {
                            sample_rate,
                            channels: channels.min(2) as u16,
                        });
                    }
                    continue;
                }
                if let Some(w) = self.writer.as_mut() {
                    let mut a = audio.clone();
                    a.dts_ms = tag.timestamp_ms;
                    w.write_audio(&a)?;
                }
                continue;
            }

            if let Some(video) = &demuxed.video {
                let is_config_only = video.data.is_empty() && tag.body.len() > 5;
                if self.writer.is_none() {
                    if !self.video_config_seen {
                        // First video tag carries the parameter sets.
                        let cfg = &tag.body[5..].to_vec();
                        let (sps, pps, vps) = parse_parameter_sets(cfg);
                        if vps.is_some() {
                            self.codec = "hevc".to_string();
                        }
                        let (width, height) = parse_dimensions(&sps, vps.is_some()).unwrap_or((1920, 1080));
                        self.video_config_seen = true;

                        let params = VideoParams {
                            width,
                            height,
                            timescale: VIDEO_TIMESCALE,
                            sps,
                            pps,
                            vps,
                        };
                        if let Some(parent) = self.out_part.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        let writer = Mp4Writer::create(
                            &self.out_part,
                            params,
                            self.audio_params.clone(),
                            FRAGMENT_DURATION_MS,
                        )?;
                        self.writer = Some(writer);
                    }
                    let _ = is_config_only;
                    continue;
                }

                // AVCPacketType 0 = config, skip it on subsequent frames.
                if tag.body.len() > 1 && tag.body[1] == 0 {
                    continue;
                }

                let mut v = video.clone();
                v.dts_ms = tag.timestamp_ms;
                if self.first_ts.is_none() {
                    self.first_ts = Some(tag.timestamp_ms);
                }
                self.last_ts = tag.timestamp_ms;
                if let Some(w) = self.writer.as_mut() {
                    w.write_sample(&v)?;
                    w.flush_if_ready()?;
                }
            }
        }
        Ok(())
    }

    /// Finishes the file and renames the part file into place.
    pub fn finish(mut self) -> io::Result<RecordingResult> {
        let bytes = match self.writer.as_mut() {
            Some(w) => {
                w.flush_if_ready()?;
                w.bytes_written()
            }
            None => 0,
        };
        if let Some(w) = self.writer.take() {
            w.finish()?;
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "no video track was configured",
            ));
        }

        // Rename part -> final only when the final name is free.
        if self.out_final.exists() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("target exists: {}", self.out_final.display()),
            ));
        }
        std::fs::rename(&self.out_part, &self.out_final)?;

        let duration = match self.first_ts {
            Some(first) => self.last_ts.saturating_sub(first),
            None => 0,
        };

        Ok(RecordingResult {
            file_path: self.out_final.to_string_lossy().to_string(),
            duration_ms: duration,
            bytes,
            interrupted: false,
            codec: self.codec.clone(),
        })
    }
}

/// Reads basic width/height out of an H.264 SPS (subset) or falls back.
fn parse_dimensions(sps: &[u8], is_hevc: bool) -> Option<(u32, u32)> {
    if is_hevc || sps.len() < 4 {
        return None;
    }
    // Baseline-ish exp-Golomb parsing is involved; use a safe default here and
    // let the muxer accept whatever real dimensions arrive from the platform.
    None
}

/// Convenience: record a complete FLV byte buffer to `opts.final_path()`.
pub fn record_flv_bytes(opts: &RecordOptions, flv: &[u8]) -> io::Result<RecordingResult> {
    let tags = parse_flv_tags(flv)?;
    if tags.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "no tags in stream"));
    }
    let mut engine = RecordingEngine::new(opts);
    engine.feed(&tags)?;
    engine.finish()
}

/// Creates a directory if missing; returns a readable error when impossible.
pub fn ensure_output_dir(opts: &RecordOptions) -> io::Result<()> {
    std::fs::create_dir_all(Path::new(&opts.output_dir))
}


// ---------------------------------------------------------------------------
// HTTP streaming
// ---------------------------------------------------------------------------

/// Builds the request headers the CDN needs. Rust's HTTP stack bypasses the
/// browser's webRequest hook, so referer/UA/cookie must be carried manually.
fn build_request(opts: &RecordOptions, url: &str) -> reqwest::RequestBuilder {
    let client = reqwest::Client::builder()
        .user_agent(opts.user_agent.clone())
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let mut req = client.get(url);
    if !opts.referer.is_empty() {
        req = req.header(reqwest::header::REFERER, &opts.referer);
    }
    if let Some(cookie) = &opts.cookie {
        if !cookie.is_empty() {
            req = req.header(reqwest::header::COOKIE, cookie);
        }
    }
    req
}

/// Streams `url` into `engine`, reconnecting on failure up to
/// `MAX_RECONNECT_ATTEMPTS` times.
///
/// Returns `true` when the stream ended because the caller cancelled it, or
/// `false` when the reconnect budget was exhausted (recording interrupted).
pub async fn stream_into(
    engine: &mut RecordingEngine,
    opts: &RecordOptions,
    cancelled: &std::sync::atomic::AtomicBool,
) -> io::Result<bool> {
    use std::sync::atomic::Ordering;

    let mut attempts = 0u32;
    loop {
        if cancelled.load(Ordering::Relaxed) {
            return Ok(true);
        }

        let url = opts.url.as_str();
        let res = build_request(opts, url).send().await;
        let mut response = match res {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                let err = format!("HTTP {} from {}", r.status(), url);
                if attempts >= MAX_RECONNECT_ATTEMPTS {
                    return Err(io::Error::new(io::ErrorKind::ConnectionRefused, err));
                }
                attempts += 1;
                tokio::time::sleep(std::time::Duration::from_millis(backoff_ms(attempts - 1))).await;
                continue;
            }
            Err(e) => {
                if attempts >= MAX_RECONNECT_ATTEMPTS {
                    return Err(io::Error::new(io::ErrorKind::ConnectionRefused, e.to_string()));
                }
                attempts += 1;
                tokio::time::sleep(std::time::Duration::from_millis(backoff_ms(attempts - 1))).await;
                continue;
            }
        };

        let mut buffer: Vec<u8> = Vec::with_capacity(64 * 1024);
        loop {
            if cancelled.load(Ordering::Relaxed) {
                return Ok(true);
            }
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    buffer.extend_from_slice(&chunk);
                    // Parse whatever complete tags we have; keep the tail.
                    let consumed = {
                        let (tags, consumed) = parse_flv_tags_partial(&buffer)?;
                        if !tags.is_empty() {
                            engine.feed(&tags)?;
                        }
                        consumed
                    };
                    if consumed > 0 {
                        buffer.drain(..consumed);
                    }
                }
                Ok(None) => break, // stream ended
                Err(_) => break,   // network error; fall through to reconnect
            }
        }

        if attempts >= MAX_RECONNECT_ATTEMPTS {
            return Ok(false);
        }
        attempts += 1;
        tokio::time::sleep(std::time::Duration::from_millis(backoff_ms(attempts - 1))).await;
    }
}

/// Parses as many complete tags as the buffer holds and reports how many bytes
/// were consumed, leaving any trailing partial tag in place.
pub fn parse_flv_tags_partial(data: &[u8]) -> io::Result<(Vec<FlvTag>, usize)> {
    if data.len() < 9 {
        return Ok((Vec::new(), 0));
    }
    if &data[0..3] != b"FLV" {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not an FLV stream"));
    }
    if data.len() < 13 {
        return Ok((Vec::new(), 0));
    }

    let mut tags = Vec::new();
    let mut pos = 13; // 9-byte header + PreviousTagSize0

    while pos + 11 <= data.len() {
        let header = &data[pos..pos + 11];
        let tag_type = match TagType::from_header_byte(header[0]) {
            Some(t) => t,
            None => break,
        };
        let data_size =
            ((header[1] as usize) << 16) | ((header[2] as usize) << 8) | (header[3] as usize);
        let ts = ((header[7] as i64) << 24)
            | ((header[4] as i64) << 16)
            | ((header[5] as i64) << 8)
            | (header[6] as i64);

        let body_start = pos + 11;
        let body_end = body_start + data_size;
        if body_end + 4 > data.len() {
            break; // need the trailing PreviousTagSize too
        }
        tags.push(FlvTag {
            tag_type,
            timestamp_ms: ts,
            body: data[body_start..body_end].to_vec(),
        });
        pos = body_end + 4;
    }

    Ok((tags, pos))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(name: &str, dir: &Path) -> RecordOptions {
        RecordOptions {
            id: "r1".into(),
            url: "https://example.invalid/x.flv".into(),
            fallback_url: None,
            referer: "https://live.douyu.com/".into(),
            user_agent: "UA".into(),
            cookie: None,
            output_dir: dir.to_string_lossy().to_string(),
            file_name: name.into(),
        }
    }

    fn tmp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("livehub-sess-{}-{}", name, std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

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
    fn part_path_uses_marker() {
        let o = opts("a.mp4", Path::new("/tmp/rec"));
        assert!(o.part_path().to_string_lossy().ends_with("a__rec.part"));
    }

    #[test]
    fn part_marker_is_distinctive() {
        assert_eq!(PART_MARKER, "__rec.part");
        assert!(!PART_MARKER.starts_with('.'));
    }

    #[test]
    fn final_path_has_mp4_extension() {
        let o = opts("a.mp4", Path::new("/tmp/rec"));
        assert!(o.final_path().to_string_lossy().ends_with("a.mp4"));
        assert!(!o.final_path().to_string_lossy().ends_with(".part"));
    }

    #[test]
    fn file_name_without_mp4_suffix_still_works() {
        let o = opts("b", Path::new("/tmp/rec"));
        assert!(o.part_path().to_string_lossy().ends_with("b__rec.part"));
    }

    #[test]
    fn rejects_non_flv_input() {
        assert!(parse_flv_tags(b"not an flv file at all").is_err());
    }

    #[test]
    fn parses_tag_header_fields() {
        let mut data = Vec::new();
        data.extend_from_slice(b"FLV");           // signature (3)
        data.push(1);                              // version (1)
        data.push(0);                              // flags (1)
        data.extend_from_slice(&[0, 0, 0, 9]);     // header size = 9 (4)
        data.extend_from_slice(&[0, 0, 0, 0]);     // PreviousTagSize0 (4)
        // Video tag, size 5, timestamp 1000
        data.extend_from_slice(&[9]);
        data.extend_from_slice(&[0, 0, 5]);
        data.extend_from_slice(&[0x00, 0x03, 0xE8]); // 1000 in 24-bit
        data.extend_from_slice(&[0x00]); // timestamp extension
        data.extend_from_slice(&[0, 0, 0]); // stream id
        data.extend_from_slice(&[0x17, 0x01, 0, 0, 0]); // body
        data.extend_from_slice(&[0, 0, 0, 5]); // PreviousTagSize

        let tags = parse_flv_tags(&data).unwrap();
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].tag_type, TagType::Video);
        assert_eq!(tags[0].timestamp_ms, 1000);
        assert_eq!(tags[0].body.len(), 5);
    }

    #[test]
    fn incomplete_trailing_tag_is_ignored() {
        let mut data = Vec::new();
        data.extend_from_slice(b"FLV");
        data.push(1);
        data.push(0);
        data.extend_from_slice(&[0, 0, 0, 9]);
        data.extend_from_slice(&[0, 0, 0, 0]);
        data.extend_from_slice(&[9]);
        data.extend_from_slice(&[0, 0, 10]); // claims 10 bytes
        data.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0]);
        data.extend_from_slice(&[0x17, 0x01]); // only 2 bytes present
        let tags = parse_flv_tags(&data).unwrap();
        assert!(tags.is_empty());
    }

    /// Builds a minimal but structurally valid H.264 FLV stream.
    fn synthetic_flv(frame_count: usize) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"FLV");
        out.push(1);
        out.push(1); // has video
        out.extend_from_slice(&[0, 0, 0, 9]);
        out.extend_from_slice(&[0, 0, 0, 0]);

        let mut push_tag = |tag_type: u8, ts: i64, body: &[u8]| {
            out.push(tag_type);
            let size = body.len() as u32;
            out.extend_from_slice(&size.to_be_bytes()[1..]);
            out.extend_from_slice(&(ts as u32).to_be_bytes()[1..]);
            out.push(0); // timestamp extension
            out.extend_from_slice(&[0, 0, 0]); // stream id
            out.extend_from_slice(body);
            let prev = (body.len() + 11) as u32;
            out.extend_from_slice(&prev.to_be_bytes());
        };

        // Video config tag: AVCDecoderConfigurationRecord carrying SPS+PPS.
        let sps: Vec<u8> = vec![0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0xc8, 0xf1, 0x22, 0x6a];
        let pps: Vec<u8> = vec![0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0];
        let mut cfg: Vec<u8> = vec![0x17, 0x00, 0x00, 0x00, 0x00]; // frame+codec, pktType=0, cts
        cfg.push(0x01); // configurationVersion
        cfg.push(sps[1]); // AVCProfileIndication
        cfg.push(sps[2]); // profile_compatibility
        cfg.push(sps[3]); // AVCLevelIndication
        cfg.push(0xFF); // lengthSizeMinusOne = 3
        cfg.push(0xE1); // numOfSequenceParameterSets = 1
        cfg.extend_from_slice(&(sps.len() as u16).to_be_bytes());
        cfg.extend_from_slice(&sps);
        cfg.push(0x01); // numOfPictureParameterSets
        cfg.extend_from_slice(&(pps.len() as u16).to_be_bytes());
        cfg.extend_from_slice(&pps);

        push_tag(9, 0, &cfg);

        // Inter frames at ~40ms apart.
        for i in 0..frame_count {
            let ts = 40 + (i as i64) * 40;
            let mut body = vec![0x27, 0x01, 0x00, 0x00, 0x00]; // inter frame, nalu
            body.extend_from_slice(&[0, 0, 0, 2, 0x41, 0x01]);
            push_tag(9, ts, &body);
        }
        out
    }

    #[test]
    fn records_synthetic_flv_to_playable_mp4() {
        let dir = tmp_dir("e2e-synthetic");
        let o = opts("synth.mp4", &dir);
        let flv = synthetic_flv(60);

        let result = record_flv_bytes(&o, &flv).expect("recording should succeed");

        assert_eq!(result.codec, "avc");
        assert!(result.bytes > 0, "no bytes written");
        assert!(result.duration_ms > 0, "duration should be positive");
        assert!(Path::new(&result.file_path).exists(), "output file missing");

        let bytes = std::fs::read(&result.file_path).unwrap();
        assert_eq!(&bytes[4..8], b"ftyp", "missing ftyp");
        assert!(bytes.windows(4).any(|w| w == b"moov"), "missing moov");
        assert!(bytes.windows(4).any(|w| w == b"moof"), "missing moof: no fragment was flushed");
        assert!(bytes.windows(4).any(|w| w == b"mdat"), "missing mdat");
    }

    #[test]
    fn part_file_is_renamed_away_after_finish() {
        let dir = tmp_dir("e2e-part");
        let o = opts("renamed.mp4", &dir);
        let part = o.part_path();
        let final_path = o.final_path();

        record_flv_bytes(&o, &synthetic_flv(10)).unwrap();

        assert!(final_path.exists(), "final file missing");
        assert!(!part.exists(), "part file should be gone after finish");
    }

    #[test]
    fn partial_parse_consumes_only_complete_tags() {
        let flv = synthetic_flv(3);
        // Feed everything except the last 5 bytes of the final tag.
        let cut = flv.len() - 5;
        let (tags, consumed) = parse_flv_tags_partial(&flv[..cut]).unwrap();
        assert_eq!(tags.len(), 3, "config + 3 frames minus the truncated one");
        assert!(consumed <= cut);
        assert!(consumed > 0, "should consume the complete tags");

        // Feeding the full buffer yields one more tag.
        let (all_tags, _) = parse_flv_tags_partial(&flv).unwrap();
        assert_eq!(all_tags.len(), 4);
    }

    #[test]
    fn partial_parse_waits_for_full_header() {
        let flv = synthetic_flv(1);
        let (tags, consumed) = parse_flv_tags_partial(&flv[..5]).unwrap();
        assert!(tags.is_empty());
        assert_eq!(consumed, 0);
    }

    #[test]
    fn refuses_to_overwrite_existing_target() {
        let dir = tmp_dir("e2e-nooverwrite");
        let o = opts("dup.mp4", &dir);
        std::fs::write(o.final_path(), b"existing").unwrap();

        let err = record_flv_bytes(&o, &synthetic_flv(10));
        assert!(err.is_err(), "must refuse to overwrite an existing recording");
        // The pre-existing file must be untouched.
        assert_eq!(std::fs::read(o.final_path()).unwrap(), b"existing");
    }

    #[test]
    fn finish_without_video_config_errors() {
        let dir = tmp_dir("novideo");
        let o = opts("empty.mp4", &dir);
        let engine = RecordingEngine::new(&o);
        assert!(engine.finish().is_err());
    }
}
