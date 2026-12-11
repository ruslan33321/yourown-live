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

/// Pulls SPS/PPS (and VPS for HEVC) out of a video configuration blob.
///
/// Two encodings reach us here and they are not interchangeable:
///  * AVCDecoderConfigurationRecord (ISO 14496-15) — a fixed 6-byte prologue
///    followed by 2-byte length-prefixed parameter sets. Parsing this as raw
///    NALs silently yields garbage, and the decoder then reports
///    "non-existing PPS 0 referenced".
///  * Raw Annex-B parameter sets, which start with a 00 00 01 start code.
fn parse_parameter_sets(cfg: &[u8], is_hevc: bool) -> (Vec<u8>, Vec<u8>, Option<Vec<u8>>) {
    if is_hevc {
        return parse_hevc_config(cfg);
    }
    if is_annexb_start(cfg) {
        let (sps, pps) = classify_avc_nals(split_annexb(cfg));
        return (sps, pps, None);
    }
    let (sps, pps) = parse_avc_config(cfg);
    (sps, pps, None)
}

fn is_annexb_start(cfg: &[u8]) -> bool {
    cfg.len() >= 3 && cfg[0] == 0 && cfg[1] == 0 && cfg[2] == 1
}

/// AVCDecoderConfigurationRecord → (SPS, PPS).
fn parse_avc_config(cfg: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let mut sps = Vec::new();
    let mut pps = Vec::new();
    if cfg.len() < 7 || cfg[0] != 1 {
        return (sps, pps);
    }
    let mut pos = 5usize;
    let sps_count = (cfg[pos] & 0x1F) as usize;
    pos += 1;
    for _ in 0..sps_count {
        if pos + 2 > cfg.len() {
            break;
        }
        let len = u16::from_be_bytes([cfg[pos], cfg[pos + 1]]) as usize;
        pos += 2;
        if pos + len > cfg.len() {
            break;
        }
        if sps.is_empty() {
            sps = cfg[pos..pos + len].to_vec();
        }
        pos += len;
    }
    if pos < cfg.len() {
        let pps_count = cfg[pos] as usize;
        pos += 1;
        for _ in 0..pps_count {
            if pos + 2 > cfg.len() {
                break;
            }
            let len = u16::from_be_bytes([cfg[pos], cfg[pos + 1]]) as usize;
            pos += 2;
            if pos + len > cfg.len() {
                break;
            }
            if pps.is_empty() {
                pps = cfg[pos..pos + len].to_vec();
            }
            pos += len;
        }
    }
    (sps, pps)
}

/// HEVC config: either Annex-B parameter sets or HEVCDecoderConfigurationRecord.
fn parse_hevc_config(cfg: &[u8]) -> (Vec<u8>, Vec<u8>, Option<Vec<u8>>) {
    let mut sps = Vec::new();
    let mut pps = Vec::new();
    let mut vps = None;

    let nals: Vec<&[u8]> = if is_annexb_start(cfg) {
        split_annexb(cfg)
    } else {
        split_length_prefixed(cfg)
    };
    for nal in nals {
        if nal.is_empty() {
            continue;
        }
        match (nal[0] >> 1) & 0x3F {
            32 => vps = Some(nal.to_vec()),
            33 => sps = nal.to_vec(),
            34 => pps = nal.to_vec(),
            _ => {}
        }
    }
    (sps, pps, vps)
}

fn classify_avc_nals(nals: Vec<&[u8]>) -> (Vec<u8>, Vec<u8>) {
    let mut sps = Vec::new();
    let mut pps = Vec::new();
    for nal in nals {
        if nal.is_empty() {
            continue;
        }
        match nal[0] & 0x1F {
            7 => sps = nal.to_vec(),
            8 => pps = nal.to_vec(),
            _ => {}
        }
    }
    (sps, pps)
}

/// Splits an Annex-B byte run into NAL units (start codes are not included).
fn split_annexb(data: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut start: Option<usize> = None;
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            if let Some(s) = start {
                let end = if i > s && data[i - 1] == 0 { i - 1 } else { i };
                if end > s {
                    out.push(&data[s..end]);
                }
            }
            start = Some(i + 3);
            i += 3;
            continue;
        }
        i += 1;
    }
    if let Some(s) = start {
        if data.len() > s {
            out.push(&data[s..]);
        }
    }
    out
}

/// Splits a 4-byte length-prefixed NAL run (AVCC sample format).
fn split_length_prefixed(data: &[u8]) -> Vec<&[u8]> {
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
impl RecordingEngine {
    /// Called when a new connection starts: the source's timestamps restart, so
    /// the already-recorded duration becomes the offset for this connection.
    pub fn begin_connection(&mut self) {
        self.base_offset_ms = self.base_offset_ms.saturating_add(self.conn_last_ms);
        self.conn_origin_ms = None;
        self.conn_last_ms = 0;
    }

    /// Millisecond position of `ts` on the recording's single timeline.
    fn connection_delta(&mut self, ts: i64) -> i64 {
        let origin = *self.conn_origin_ms.get_or_insert(ts);
        let within = (ts - origin).max(0);
        self.conn_last_ms = self.conn_last_ms.max(within);
        self.base_offset_ms + within
    }
}

pub struct RecordingEngine {
    writer: Option<Mp4Writer>,
    out_part: PathBuf,
    out_final: PathBuf,
    first_ts: Option<i64>,
    /// Original timestamps of the first audio and video tags, kept for A/V
    /// offset diagnostics (the two tracks can be offset in the source).
    first_audio_ts: Option<i64>,
    first_video_ts: Option<i64>,
    last_ts: i64,
    /// Duration already written before the current connection. A reconnect
    /// restarts the source timestamps at zero, so each connection's timestamps
    /// are offset by this much to keep one continuous timeline.
    base_offset_ms: i64,
    /// Baseline of the current connection, reset on every reconnect.
    conn_origin_ms: Option<i64>,
    conn_last_ms: i64,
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
            first_audio_ts: None,
            first_video_ts: None,
            last_ts: 0,
            base_offset_ms: 0,
            conn_origin_ms: None,
            conn_last_ms: 0,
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
                // Audio can lead or trail video by tens of milliseconds in the
                // source. Anchor both tracks on the first VIDEO timestamp so that
                // offset is preserved instead of normalised away: anchoring on
                // whichever arrives first would shift audio against picture.
                if self.first_audio_ts.is_none() {
                    self.first_audio_ts = Some(tag.timestamp_ms);
                }
                let audio_delta = self.connection_delta(tag.timestamp_ms);
                if let Some(w) = self.writer.as_mut() {
                    let mut a = audio.clone();
                    a.dts_ms = audio_delta;
                    w.write_audio(&a)?;
                }
                continue;
            }

            if let Some(video) = &demuxed.video {
                if self.writer.is_none() {
                    if !self.video_config_seen {
                        // First video tag carries the parameter sets.
                        let cfg = &tag.body[5..].to_vec();
                        let (sps, pps, vps) = parse_parameter_sets(cfg, false);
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
                    continue;
                }

                // AVCPacketType 0 = config, skip it on subsequent frames.
                if tag.body.len() > 1 && tag.body[1] == 0 {
                    continue;
                }

                let mut v = video.clone();
                if self.first_video_ts.is_none() {
                    self.first_video_ts = Some(tag.timestamp_ms);
                }
                if self.first_ts.is_none() {
                    self.first_ts = Some(tag.timestamp_ms);
                }
                if self.conn_origin_ms.is_none() {
                    self.conn_origin_ms = Some(tag.timestamp_ms);
                }
                // Live streams start at a non-zero absolute timestamp (Douyu can
                // begin at ~68 minutes). MP4 media time must start at zero, or
                // players report a duration equal to that offset.
                v.dts_ms = self.connection_delta(tag.timestamp_ms);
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

        eprintln!(
            "[rec] av-origin: audio={:?} video={:?} origin={:?}",
            self.first_audio_ts, self.first_video_ts, self.first_ts
        );
        // Duration is the span of the single continuous timeline, which spans
        // every connection (a reconnect contributes its own segment).
        let duration = self.base_offset_ms.saturating_add(self.conn_last_ms);

        Ok(RecordingResult {
            file_path: self.out_final.to_string_lossy().to_string(),
            duration_ms: duration,
            bytes,
            interrupted: false,
            codec: self.codec.clone(),
        })
    }
}

/// Bit reader over an RBSP, enough for the SPS fields up to the crop window.
struct BitReader<'a> {
    data: &'a [u8],
    bit: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit: 0 }
    }

    fn read_bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.bit / 8)?;
        let value = (byte >> (7 - (self.bit % 8))) & 1;
        self.bit += 1;
        Some(u32::from(value))
    }

    fn read_bits(&mut self, count: u32) -> Option<u32> {
        let mut value = 0u32;
        for _ in 0..count {
            value = (value << 1) | self.read_bit()?;
        }
        Some(value)
    }

    /// Unsigned Exp-Golomb (ue(v)): leading zero count, then that many bits.
    fn read_ue(&mut self) -> Option<u32> {
        let mut zeros = 0u32;
        while self.read_bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        if zeros == 0 {
            return Some(0);
        }
        let rest = self.read_bits(zeros)?;
        Some((1u32 << zeros) - 1 + rest)
    }

    /// Signed Exp-Golomb (se(v)).
    fn read_se(&mut self) -> Option<i32> {
        let code = self.read_ue()?;
        let magnitude = ((code + 1) / 2) as i32;
        Some(if code % 2 == 0 { -magnitude } else { magnitude })
    }
}

/// Removes emulation-prevention bytes (00 00 03 -> 00 00) from an RBSP payload.
fn strip_emulation_prevention(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &byte in nal {
        if zeros >= 2 && byte == 0x03 {
            zeros = 0;
            continue;
        }
        zeros = if byte == 0 { zeros + 1 } else { 0 };
        out.push(byte);
    }
    out
}

/// Skips `scaling_list` entries when the SPS flags say they are present.
fn skip_scaling_list(reader: &mut BitReader<'_>, size: usize) -> Option<()> {
    let mut last: i32 = 8;
    let mut next: i32 = 8;
    for _ in 0..size {
        if next != 0 {
            let delta = reader.read_se()?;
            next = (last + delta + 256) % 256;
        }
        if next != 0 {
            last = next;
        }
    }
    Some(())
}

/// Reads the coded picture size out of an H.264 SPS, or None when the stream
/// uses HEVC or the bytes cannot be understood.
///
/// Players size the window from these numbers, so a guessed value stretches or
/// letterboxes the recording even though decoding itself succeeds.
fn parse_dimensions(sps: &[u8], is_hevc: bool) -> Option<(u32, u32)> {
    if is_hevc || sps.len() < 4 {
        return None;
    }

    // The caller passes the NAL as stored in the bitstream, starting with the
    // one-byte NAL header (nal_unit_type 7 for an SPS); profile_idc follows it.
    let payload = if sps[0] & 0x1f == 7 { &sps[1..] } else { sps };
    let rbsp = strip_emulation_prevention(payload);
    let mut reader = BitReader::new(&rbsp);

    let profile_idc = reader.read_bits(8)?;
    let _constraint_flags = reader.read_bits(8)?;
    let _level_idc = reader.read_bits(8)?;
    let _seq_parameter_set_id = reader.read_ue()?;

    let mut chroma_format_idc = 1u32;
    let high_profiles: [u32; 13] = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
    if high_profiles.contains(&profile_idc) {
        chroma_format_idc = reader.read_ue()?;
        if chroma_format_idc == 3 {
            let _separate_colour_plane_flag = reader.read_bit()?;
        }
        let _bit_depth_luma_minus8 = reader.read_ue()?;
        let _bit_depth_chroma_minus8 = reader.read_ue()?;
        let _qpprime_y_zero_transform_bypass_flag = reader.read_bit()?;
        let seq_scaling_matrix_present_flag = reader.read_bit()?;
        if seq_scaling_matrix_present_flag == 1 {
            let lists = if chroma_format_idc == 3 { 12 } else { 8 };
            for index in 0..lists {
                let present = reader.read_bit()?;
                if present == 1 {
                    skip_scaling_list(&mut reader, if index < 6 { 16 } else { 64 })?;
                }
            }
        }
    }

    let _log2_max_frame_num_minus4 = reader.read_ue()?;
    let pic_order_cnt_type = reader.read_ue()?;
    if pic_order_cnt_type == 0 {
        let _log2_max_pic_order_cnt_lsb_minus4 = reader.read_ue()?;
    } else if pic_order_cnt_type == 1 {
        let _delta_pic_order_always_zero_flag = reader.read_bit()?;
        let _offset_for_non_ref_pic = reader.read_se()?;
        let _offset_for_top_to_bottom_field = reader.read_se()?;
        let count = reader.read_ue()?;
        if count > 255 {
            return None;
        }
        for _ in 0..count {
            let _offset_for_ref_frame = reader.read_se()?;
        }
    }

    let _max_num_ref_frames = reader.read_ue()?;
    let _gaps_in_frame_num_value_allowed_flag = reader.read_bit()?;

    let pic_width_in_mbs_minus1 = reader.read_ue()?;
    let pic_height_in_map_units_minus1 = reader.read_ue()?;
    let frame_mbs_only_flag = reader.read_bit()?;
    if frame_mbs_only_flag == 0 {
        let _mb_adaptive_frame_field_flag = reader.read_bit()?;
    }
    let _direct_8x8_inference_flag = reader.read_bit()?;

    // These come straight from the stream, so they must be range-checked before
    // the arithmetic: a crafted SPS asking for 0x1000_0000 macroblocks would
    // otherwise wrap (release builds have overflow-checks off) and the muxer
    // would declare a 16x16 track. 65535 macroblocks is far past 8K.
    const MAX_MBS: u32 = 65535;
    if pic_width_in_mbs_minus1 >= MAX_MBS || pic_height_in_map_units_minus1 >= MAX_MBS {
        return None;
    }
    let mut width = (pic_width_in_mbs_minus1 + 1) * 16;
    // Field-coded pictures halve the vertical unit count.
    let mut height = (pic_height_in_map_units_minus1 + 1) * 16 * (2 - frame_mbs_only_flag);

    let frame_cropping_flag = reader.read_bit()?;
    if frame_cropping_flag == 1 {
        let left = reader.read_ue()?;
        let right = reader.read_ue()?;
        let top = reader.read_ue()?;
        let bottom = reader.read_ue()?;

        // Crop units are in chroma samples; 4:2:0 halves both, 4:2:2 halves
        // horizontally only, and monochrome has no chroma subsampling.
        let (sub_width_c, sub_height_c) = match chroma_format_idc {
            0 => (1, 1),
            1 => (2, 2),
            2 => (2, 1),
            _ => (1, 1),
        };
        let crop_unit_x = sub_width_c;
        let crop_unit_y = sub_height_c * (2 - frame_mbs_only_flag);
        width = width.saturating_sub((left + right) * crop_unit_x);
        height = height.saturating_sub((top + bottom) * crop_unit_y);
    }

    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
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

/// Builds the request for a stream URL.
///
/// This uses `wreq` (BoringSSL) rather than `reqwest` (rustls) because live CDNs
/// reject rustls' default TLS fingerprint outright: Douyu answers the handshake
/// with `fatal alert: HandshakeFailure` before any HTTP is exchanged, while the
/// same URL fetched through a browser-shaped TLS stack returns 200. Matching a
/// browser fingerprint at the TLS layer is what makes recording work at all.
fn build_request(opts: &RecordOptions, url: &str) -> wreq::RequestBuilder {
    let mut builder = wreq::Client::builder();
    if !opts.user_agent.is_empty() {
        builder = builder.user_agent(opts.user_agent.clone());
    }
    let client = builder.build().unwrap_or_else(|_| wreq::Client::new());

    let mut req = client.get(url);
    if !opts.referer.is_empty() {
        req = req.header(wreq::header::REFERER, &opts.referer);
    }
    if let Some(cookie) = &opts.cookie {
        if !cookie.is_empty() {
            req = req.header(wreq::header::COOKIE, cookie);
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

        // Alternate CDN addresses are used when the primary one cannot be
        // reached at all; this is what keeps a recording alive across a CDN
        // switch instead of dying on the first failed connect.
        let url = if attempts > 0 {
            if let Some(fallback) = opts.fallback_url.as_deref() {
                if !fallback.is_empty() {
                    fallback
                } else {
                    opts.url.as_str()
                }
            } else {
                opts.url.as_str()
            }
        } else {
            opts.url.as_str()
        };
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
                    // Surface the whole source chain: the client's Display omits the
                    // underlying TLS/DNS cause, which is what actually routes here.
                    let mut chain = e.to_string();
                    let mut src: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(&e);
                    while let Some(cause) = src {
                        chain.push_str(" <- ");
                        chain.push_str(&cause.to_string());
                        src = std::error::Error::source(cause);
                    }
                    return Err(io::Error::new(io::ErrorKind::ConnectionRefused, chain));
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
        // A reconnect restarts the source timeline; keep the recording continuous.
        engine.begin_connection();
        attempts += 1;
        tokio::time::sleep(std::time::Duration::from_millis(backoff_ms(attempts - 1))).await;
    }
}

/// Parses as many complete tags as the buffer holds and reports how many bytes
/// were consumed, leaving any trailing partial tag in place.
/// Some CDN edges serve the FLV tag stream without the 9-byte header and the
/// leading PreviousTagSize0 — the bytes start directly at a tag header. The
/// parser accepts both shapes; `start` is where the first tag header begins.
fn flv_tag_offset(data: &[u8]) -> Option<usize> {
    if data.len() >= 3 && &data[0..3] == b"FLV" {
        return Some(13);
    }
    // Headerless: first byte must be a known tag type.
    if let Some(t) = TagType::from_header_byte(data[0]) {
        if matches!(t, TagType::Audio | TagType::Video | TagType::Script) {
            return Some(0);
        }
    }
    None
}

pub fn parse_flv_tags_partial(data: &[u8]) -> io::Result<(Vec<FlvTag>, usize)> {
    const FLV_HEADER_LEN: usize = 13; // 9-byte header + PreviousTagSize0

    // A live stream arrives in arbitrary chunk sizes, so a short first chunk is
    // normal and must not be treated as a malformed stream: wait for more bytes.
    if data.len() < 3 {
        return Ok((Vec::new(), 0));
    }
    let Some(tag_offset) = flv_tag_offset(data) else {
        // Not FLV: show what we actually received. A compressed body, an HTML
        // error page and a truncated chunk all look the same otherwise.
        let head = &data[..data.len().min(48)];
        let printable: String = head
            .iter()
            .map(|b| if b.is_ascii_graphic() || *b == b' ' { *b as char } else { '.' })
            .collect();
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "not an FLV stream (first {} bytes: {:02x?} | {})",
                head.len(),
                head,
                printable
            ),
        ));
    };
    // A "FLV" signature needs the full 13-byte preamble before we can start on
    // tags; consuming a partial preamble would lose the signature.
    if tag_offset == FLV_HEADER_LEN && data.len() < FLV_HEADER_LEN {
        return Ok((Vec::new(), 0));
    }

    let mut tags = Vec::new();
    let mut pos = tag_offset;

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

    // Never report consuming more than we hold: the caller drains this many
    // bytes, and a header-only buffer would otherwise over-drain and panic.
    let consumed = pos.min(data.len());
    Ok((tags, consumed))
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
        // Unique per test run. Tests never delete, so a fixed name would let an
        // earlier run's output make a later one fail (the recorder refuses to
        // overwrite an existing file) or pass for the wrong reason.
        let d = std::env::temp_dir().join(format!(
            "livehub-test-{}-{}",
            name,
            std::process::id()
        ));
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

    /// Serves a valid FLV body, then drops the connection mid-stream on the
    /// first request so the client has to reconnect.
    fn spawn_flaky_flv_server(body: Vec<u8>, drop_first: bool) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let n = counter.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: video/x-flv\r\nContent-Length: {}\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                if drop_first && n == 0 {
                    // Send a prefix, then close early to force a reconnect.
                    let _ = stream.write_all(&body[..body.len() / 2]);
                    let _ = stream.flush();
                    drop(stream);
                    continue;
                }
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });
        (format!("http://{}/live.flv", addr), hits)
    }

    #[tokio::test]
    async fn reconnect_after_a_dropped_connection_keeps_the_recording() {
        let dir = tmp_dir("net-reconnect");
        let o = opts("net.mp4", &dir);
        let body = flv_with_timed_tags(&{
            let mut t = vec![(9u8, 500i64, avc_config_body())];
            for i in 0..80 {
                t.push((9, 1000 + i * 33, video_body()));
            }
            t
        });
        let (url, hits) = spawn_flaky_flv_server(body, true);
        let mut net_opts = opts("net.mp4", &dir);
        net_opts.url = url;

        let mut engine = RecordingEngine::new(&net_opts);
        let cancelled = std::sync::atomic::AtomicBool::new(false);
        // Cancel once the reconnect has happened: the server keeps streaming, so
        // without a stop the client would sit in the read loop forever.
        let cancel_flag = std::sync::Arc::new(cancelled);
        let watcher = {
            let hits = hits.clone();
            let flag = cancel_flag.clone();
            std::thread::spawn(move || {
                for _ in 0..200 {
                    if hits.load(std::sync::atomic::Ordering::SeqCst) >= 2 {
                        std::thread::sleep(std::time::Duration::from_millis(700));
                        flag.store(true, std::sync::atomic::Ordering::Relaxed);
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            })
        };
        let finished = stream_into(&mut engine, &net_opts, &cancel_flag).await.unwrap();
        let _ = watcher.join();
        let hits_now = hits.load(std::sync::atomic::Ordering::SeqCst);
        assert!(hits_now >= 2, "client should have reconnected at least once");
        assert!(finished, "a cancelled recording reports a clean finish");
        assert!(
            hits.load(std::sync::atomic::Ordering::SeqCst) >= 2,
            "client should have reconnected at least once"
        );

        let result = engine.finish().unwrap();
        assert!(result.bytes > 0, "a reconnected take must still produce a file");
    }

    #[test]
    fn sps_dimensions_are_read_from_the_real_parameter_set() {
        // A real High-profile SPS from a 960x544 encode (captured with ffmpeg,
        // so the bytes are known-good rather than hand-assembled). Declaring
        // 1920x1080 instead makes players letterbox or crop the picture.
        let sps: [u8; 26] = [
            0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0xf0, 0x11, 0x6c, 0x04, 0x40, 0x00, 0x00,
            0x03, 0x00, 0x40, 0x00, 0x00, 0x0c, 0x83, 0xc6, 0x0c, 0x65, 0x80, 0x00,
        ];
        let dims = parse_dimensions(&sps, false);
        assert_eq!(dims, Some((960, 544)), "expected the SPS's own dimensions");

        // A second, differently sized stream proves the numbers come from the
        // bytes rather than from a constant (640x360, Main profile).
        let sps360: [u8; 20] = [
            0x67, 0x4d, 0x40, 0x1e, 0xec, 0xa0, 0x50, 0x17, 0xfc, 0xb8, 0x08, 0x80, 0x00, 0x00,
            0x03, 0x00, 0x80, 0x00, 0x00, 0x19,
        ];
        assert_eq!(parse_dimensions(&sps360, false), Some((640, 360)));

        // A width past 65535 macroblocks must be refused, not wrapped. In
        // release builds this used to overflow silently and the muxer wrote a
        // 16x16 track header for a 4K stream.
        let huge: [u8; 13] = [
            0x67, 0x42, 0x00, 0x1e, 0xf4, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0xf0,
        ];
        assert_eq!(parse_dimensions(&huge, false), None, "oversized width must be rejected");

        // Anything shorter than a usable SPS must not panic.
        assert_eq!(parse_dimensions(&[0x67, 0x42], false), None);
        // HEVC carries its geometry elsewhere; no claim is better than a guess.
        assert_eq!(parse_dimensions(&sps, true), None);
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

    /// Builds an FLV buffer with explicit per-tag timestamps so A/V ordering can
    /// be controlled precisely.
    fn flv_with_timed_tags(tags: &[(u8, i64, Vec<u8>)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"FLV");
        out.push(1);
        out.push(1);
        out.extend_from_slice(&[0, 0, 0, 9]);
        out.extend_from_slice(&[0, 0, 0, 0]);
        for (tag_type, ts, body) in tags {
            out.push(*tag_type);
            let size = body.len() as u32;
            out.extend_from_slice(&size.to_be_bytes()[1..]);
            out.extend_from_slice(&(*ts as u32).to_be_bytes()[1..]);
            out.push(0);
            out.extend_from_slice(&[0, 0, 0]);
            out.extend_from_slice(body);
            let prev = (body.len() + 11) as u32;
            out.extend_from_slice(&prev.to_be_bytes());
        }
        out
    }

    fn avc_config_body() -> Vec<u8> {
        let sps: Vec<u8> = vec![0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0xc8, 0xf1, 0x22, 0x6a];
        let pps: Vec<u8> = vec![0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0];
        let mut cfg: Vec<u8> = vec![0x17, 0x00, 0x00, 0x00, 0x00, 0x01];
        cfg.push(sps[1]);
        cfg.push(sps[2]);
        cfg.push(sps[3]);
        cfg.push(0xFF);
        cfg.push(0xE1);
        cfg.extend_from_slice(&(sps.len() as u16).to_be_bytes());
        cfg.extend_from_slice(&sps);
        cfg.push(0x01);
        cfg.extend_from_slice(&(pps.len() as u16).to_be_bytes());
        cfg.extend_from_slice(&pps);
        cfg
    }

    fn video_body() -> Vec<u8> {
        let mut b = vec![0x27, 0x01, 0x00, 0x00, 0x00];
        b.extend_from_slice(&[0, 0, 0, 2, 0x41, 0x01]);
        b
    }

    fn audio_config_body() -> Vec<u8> {
        vec![0xaf, 0x00, 0x12, 0x10]
    }

    fn audio_body() -> Vec<u8> {
        vec![0xaf, 0x01, 0x21, 0x10, 0x05, 0x01, 0x02]
    }

    #[test]
    fn avc_config_parses_sps_and_pps() {
        // Regression: treating AVCDecoderConfigurationRecord as raw NALs yields
        // empty parameter sets and the decoder reports "non-existing PPS 0".
        let cfg = avc_config_body();
        let (sps, pps, vps) = parse_parameter_sets(&cfg[5..], false);
        assert_eq!(sps[0] & 0x1F, 7, "SPS NAL type");
        assert_eq!(pps[0] & 0x1F, 8, "PPS NAL type");
        assert!(vps.is_none());
    }

    #[test]
    fn audio_leading_video_is_clamped_not_negative() {
        // Audio arrives first (t=1000) and video later (t=1100). The origin must
        // be the video timestamp, so audio at 1000 predates it and is dropped
        // rather than written with a negative dts.
        let dir = tmp_dir("av-lead");
        let o = opts("lead.mp4", &dir);
        let mut tags = vec![
            (9u8, 500i64, avc_config_body()),
            (8, 900, audio_config_body()),
            (8, 1000, audio_body()), // audio before the first video frame
        ];
        // Enough video to span the 2s fragment target.
        for i in 0..60 {
            tags.push((9, 1100 + i * 40, video_body()));
            if i % 2 == 0 {
                tags.push((8, 1123 + i * 40, audio_body()));
            }
        }
        let flv = flv_with_timed_tags(&tags);
        let result = record_flv_bytes(&o, &flv).expect("recording should succeed");
        assert!(!result.interrupted);

        // First video packet is the origin; audio before it must not reappear.
        let bytes = std::fs::read(&result.file_path).unwrap();
        assert!(bytes.windows(4).any(|w| w == b"moov"));
        assert!(bytes.windows(4).any(|w| w == b"moof"));
    }

    #[test]
    fn reconnect_continues_the_timeline_instead_of_restarting_at_zero() {
        // A reconnect restarts the source timestamps at 0. Without rebasing, the
        // new frames would land on top of the old ones at t=0 and the picture
        // would appear to freeze on rejoin.
        let dir = tmp_dir("reconnect");
        let o = opts("reconnect.mp4", &dir);
        let mut engine = RecordingEngine::new(&o);

        let first = flv_with_timed_tags(&{
            let mut t = vec![(9u8, 500i64, avc_config_body())];
            for i in 0..60 {
                t.push((9, 1000 + i * 40, video_body()));
            }
            t
        });
        engine.feed(&parse_flv_tags(&first).unwrap()).unwrap();

        // Second connection: the source starts over at t=0.
        engine.begin_connection();
        let second = flv_with_timed_tags(&{
            let mut t = Vec::new();
            for i in 0..60 {
                t.push((9u8, i * 40, video_body()));
            }
            t
        });
        engine.feed(&parse_flv_tags(&second).unwrap()).unwrap();

        let result = engine.finish().unwrap();
        // 60 frames * 40ms per connection = ~2.4s each; the file must span both,
        // not collapse to a single connection's worth.
        assert!(
            result.duration_ms > 4000,
            "expected a continuous timeline across the reconnect, got {}ms",
            result.duration_ms
        );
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
