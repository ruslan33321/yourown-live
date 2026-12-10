//! FLV tag demuxer: extracts H.264/H.265 video and AAC audio samples.

/// Video codec detected from the FLV video config tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    Avc,
    Hevc,
}

/// One decoded video sample.
#[derive(Debug, Clone)]
pub struct VideoSample {
    /// Decode timestamp in milliseconds.
    pub dts_ms: i64,
    /// Composition offset in milliseconds (may be negative).
    pub cts_offset_ms: i32,
    /// True for a keyframe.
    pub keyframe: bool,
    /// Sample payload, 4-byte length prefixed NAL units (AVCC/HVCC format).
    pub data: Vec<u8>,
}

/// One decoded audio sample.
#[derive(Debug, Clone)]
pub struct AudioSample {
    /// Decode timestamp in milliseconds.
    pub dts_ms: i64,
    /// Raw AAC frame, or the AudioSpecificConfig when `config` is `Some`.
    pub data: Vec<u8>,
    /// Present when this tag is the AudioSpecificConfig.
    pub config: Option<Vec<u8>>,
}

/// A demuxed FLV tag; at most one of the two fields is populated.
#[derive(Debug, Clone, Default)]
pub struct DemuxedTag {
    pub video: Option<VideoSample>,
    pub audio: Option<AudioSample>,
}

fn be24(buf: &[u8]) -> i32 {
    let v = ((buf[0] as i32) << 16) | ((buf[1] as i32) << 8) | (buf[2] as i32);
    // Sign-extend a 24-bit two's complement value.
    if v & 0x80_0000 != 0 {
        v - 0x100_0000
    } else {
        v
    }
}

/// Returns true when a video configuration blob is an Annex-B (start-code
/// delimited) HEVC parameter set rather than an AVCDecoderConfigurationRecord.
pub fn is_annexb_hevc(cfg: &[u8]) -> bool {
    if cfg.len() >= 4 && cfg[..4] == [0x00, 0x00, 0x00, 0x01] {
        return true;
    }
    if cfg.len() >= 3 && cfg[..3] == [0x00, 0x00, 0x01] {
        return true;
    }
    false
}

/// Converts an Annex-B byte stream (start-code delimited NAL units) to the
/// 4-byte big-endian length-prefixed form MP4 sample entries expect.
pub fn annexb_to_avcc(nal: &[u8]) -> Vec<u8> {
    // Split on 3- or 4-byte start codes.
    let mut starts: Vec<usize> = Vec::new();
    let mut sc_len: Vec<usize> = Vec::new();
    let mut i = 0;
    while i + 2 < nal.len() {
        if nal[i] == 0 && nal[i + 1] == 0 {
            if nal[i + 2] == 1 {
                starts.push(i);
                sc_len.push(3);
                i += 3;
                continue;
            }
            if i + 3 < nal.len() && nal[i + 2] == 0 && nal[i + 3] == 1 {
                starts.push(i);
                sc_len.push(4);
                i += 4;
                continue;
            }
        }
        i += 1;
    }

    let mut out = Vec::with_capacity(nal.len());
    for (idx, &start) in starts.iter().enumerate() {
        let body_start = start + sc_len[idx];
        let body_end = starts.get(idx + 1).copied().unwrap_or(nal.len());
        if body_end <= body_start {
            continue;
        }
        let body = &nal[body_start..body_end];
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(body);
    }
    out
}

/// FLV tag type byte from the 11-byte tag header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagType {
    Audio,
    Video,
    Script,
}

impl TagType {
    pub fn from_header_byte(b: u8) -> Option<TagType> {
        match b {
            8 => Some(TagType::Audio),
            9 => Some(TagType::Video),
            18 => Some(TagType::Script),
            _ => None,
        }
    }
}

/// Demuxes one FLV tag body (the bytes after the 11-byte tag header).
///
/// `tag_type` comes from the header; the body's first byte is the frame/codec
/// byte for video and the audio format byte for audio — neither carries the
/// tag type.
///
/// Timestamps are not part of the tag body, so `dts_ms` is always 0 here; the
/// FLV reader in `session` stamps samples from the tag header time field.
pub fn demux_flv_tag(tag_type: TagType, raw: &[u8]) -> Option<DemuxedTag> {
    if raw.len() < 2 {
        return None;
    }
    match tag_type {
        // Video tag: raw[1] = AVCPacketType, raw[2..5] = composition time offset.
        TagType::Video => {
            if raw.len() < 5 {
                return None;
            }
            let packet_type = raw[1];
            // High nibble 1 = keyframe, 2 = inter frame.
            let keyframe = (raw[0] >> 4) == 1;
            let cts = be24(&raw[2..5]);
            let payload = &raw[5..];
            Some(DemuxedTag {
                video: Some(VideoSample {
                    dts_ms: 0,
                    cts_offset_ms: if packet_type == 1 { cts } else { 0 },
                    keyframe,
                    data: payload.to_vec(),
                }),
                audio: None,
            })
        }
        // Audio tag: raw[1] = AACPacketType (0 = AudioSpecificConfig).
        TagType::Audio => {
            let packet_type = raw[1];
            let payload = &raw[2..];
            let (data, config) = if packet_type == 0 {
                (Vec::new(), Some(payload.to_vec()))
            } else {
                (payload.to_vec(), None)
            };
            Some(DemuxedTag {
                video: None,
                audio: Some(AudioSample {
                    dts_ms: 0,
                    data,
                    config,
                }),
            })
        }
        TagType::Script => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_annexb_hevc_config() {
        let cfg = [0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01];
        assert!(is_annexb_hevc(&cfg));
        let avc = [0x01, 0x64, 0x00, 0x1f, 0xff];
        assert!(!is_annexb_hevc(&avc));
    }

    #[test]
    fn converts_annexb_to_length_prefixed() {
        let annexb = [0, 0, 0, 1, 0x40, 0x01, 0, 0, 0, 1, 0x42, 0x01];
        let avcc = annexb_to_avcc(&annexb);
        assert_eq!(avcc, vec![0, 0, 0, 2, 0x40, 0x01, 0, 0, 0, 2, 0x42, 0x01]);
    }

    #[test]
    fn demuxes_avc_keyframe_tag() {
        // frame byte | AVCPacketType | CTS(3) | payload(4-byte length + NAL)
        let body = [0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 2, 0x65, 0x01];
        let tag = demux_flv_tag(TagType::Video, &body).expect("tag parsed");
        let v = tag.video.expect("video sample");
        assert!(v.keyframe);
        assert_eq!(v.dts_ms, 0);
        assert_eq!(v.data, vec![0, 0, 0, 2, 0x65, 0x01]);
    }

    #[test]
    fn demuxes_audio_config_tag() {
        let body = [0xaf, 0x00, 0x12, 0x10];
        let tag = demux_flv_tag(TagType::Audio, &body).expect("tag parsed");
        let a = tag.audio.expect("audio sample");
        assert_eq!(a.config, Some(vec![0x12, 0x10]));
    }

    #[test]
    fn audio_nalu_tag_has_no_config() {
        let body = [0xaf, 0x01, 0x21, 0x10, 0x05];
        let tag = demux_flv_tag(TagType::Audio, &body).expect("tag parsed");
        let a = tag.audio.expect("audio sample");
        assert!(a.config.is_none());
        assert_eq!(a.data, vec![0x21, 0x10, 0x05]);
    }

    #[test]
    fn video_cts_offset_is_sign_extended() {
        let body = [0x27, 0x01, 0xFF, 0xFF, 0xF0, 0, 0, 0, 2, 0x41, 0x01];  // same layout
        let tag = demux_flv_tag(TagType::Video, &body).expect("tag parsed");
        assert_eq!(tag.video.expect("video").cts_offset_ms, -16);
    }

    #[test]
    fn script_tag_yields_nothing() {
        let body = [0x02, 0x00, b'o', b'n'];
        assert!(demux_flv_tag(TagType::Script, &body).is_none());
    }

    #[test]
    fn rejects_truncated_tag() {
        let body = [0x17, 0x01];
        assert!(demux_flv_tag(TagType::Video, &body).is_none());
    }
}
