//! Fragmented MP4 writer built on `muxide`.
//!
//! This file is the only place that touches `muxide`. If the crate ever needs
//! replacing, rewrite this module and leave `session` untouched.

use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

use muxide::api::{AudioCodec, VideoCodec};
use muxide::fragmented::{FragmentAudioConfig, FragmentConfig, FragmentedMuxer};

use crate::recorder::flv_demux::VideoSample;

/// Video track parameters taken from the FLV video config tag.
#[derive(Debug, Clone)]
pub struct VideoParams {
    pub width: u32,
    pub height: u32,
    /// Media timescale; 90000 is the video industry default.
    pub timescale: u32,
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
    /// HEVC VPS; required for H.265.
    pub vps: Option<Vec<u8>>,
}

/// Audio track parameters taken from the FLV AAC AudioSpecificConfig.
#[derive(Debug, Clone)]
pub struct AudioParams {
    pub sample_rate: u32,
    pub channels: u16,
}

/// Writes a fragmented MP4: an init segment (ftyp+moov) up front, then
/// moof+mdat fragments as samples accumulate, so a crash loses at most the
/// fragment in flight.
pub struct Mp4Writer {
    muxer: FragmentedMuxer,
    file: File,
    init_bytes: Vec<u8>,
    bytes_written: u64,
    timescale: u32,
    sample_rate: Option<u32>,
    /// Last DTS handed to the muxer, in timescale ticks. Live FLV frequently
    /// carries several frames with the same millisecond timestamp; the muxer
    /// rejects that ("non monotonically increasing dts"), so clamp to +1 tick.
    last_video_dts: Option<u64>,
    last_audio_ts: Option<u64>,
}

impl Mp4Writer {
    pub fn create(
        path: &Path,
        video: VideoParams,
        audio: Option<AudioParams>,
        fragment_duration_ms: u32,
    ) -> io::Result<Self> {
        let config = FragmentConfig {
            width: video.width,
            height: video.height,
            timescale: video.timescale,
            fragment_duration_ms,
            sps: video.sps,
            pps: video.pps,
            vps: video.vps,
            av1_sequence_header: None,
            vp9_config: None,
        };

        let codec = if config.vps.is_some() {
            VideoCodec::H265
        } else {
            VideoCodec::H264
        };
        let _ = codec; // codec identity is implied by the parameter sets we pass

        let mut muxer = match &audio {
            Some(a) => FragmentedMuxer::new_with_audio(
                config,
                FragmentAudioConfig {
                    codec: AudioCodec::Aac(muxide::api::AacProfile::Lc),
                    sample_rate: a.sample_rate,
                    channels: a.channels,
                },
            ),
            None => FragmentedMuxer::new(config),
        }
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;

        let init_bytes = muxer.init_segment();
        let mut file = File::create(path)?;
        file.write_all(&init_bytes)?;
        file.flush()?;

        Ok(Self {
            muxer,
            file,
            bytes_written: init_bytes.len() as u64,
            init_bytes,
            timescale: video.timescale,
            sample_rate: audio.as_ref().map(|a| a.sample_rate),
            last_video_dts: None,
            last_audio_ts: None,
        })
    }

    /// The init segment already written at creation time.
    pub fn init_segment_bytes(&self) -> &[u8] {
        &self.init_bytes
    }

    /// Bytes flushed to disk so far, including the init segment.
    pub fn bytes_written(&self) -> u64 {
        self.bytes_written
    }

    fn ms_to_ticks(ms: i64, timescale: u32) -> u64 {
        let ticks = (ms as i128) * (timescale as i128) / 1000;
        ticks.max(0) as u64
    }

    pub fn write_sample(&mut self, sample: &VideoSample) -> io::Result<()> {
        let raw_dts = Self::ms_to_ticks(sample.dts_ms, self.timescale);
        let dts = match self.last_video_dts {
            Some(prev) if raw_dts <= prev => prev + 1,
            _ => raw_dts,
        };
        self.last_video_dts = Some(dts);

        let cts = (sample.cts_offset_ms as i128) * (self.timescale as i128) / 1000;
        let pts = ((dts as i128) + cts).max(0) as u64;

        self.muxer
            .write_video(pts, dts, &sample.data, sample.keyframe)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
    }

    pub fn write_audio(
        &mut self,
        sample: &crate::recorder::flv_demux::AudioSample,
    ) -> io::Result<()> {
        let rate = match self.sample_rate {
            Some(r) => r,
            // No audio track configured: silently drop rather than fail recording.
            None => return Ok(()),
        };
        let raw_ts = Self::ms_to_ticks(sample.dts_ms, rate);
        let ts = match self.last_audio_ts {
            Some(prev) if raw_ts <= prev => prev + 1,
            _ => raw_ts,
        };
        self.last_audio_ts = Some(ts);
        self.muxer
            .write_audio(ts, ts, &sample.data)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
    }

    /// Flushes a fragment if enough time has accumulated.
    pub fn flush_if_ready(&mut self) -> io::Result<()> {
        if !self.muxer.ready_to_flush() {
            return Ok(());
        }
        if let Some(segment) = self.muxer.flush_segment() {
            self.file.write_all(&segment)?;
            self.file.flush()?;
            self.bytes_written += segment.len() as u64;
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<()> {
        self.flush_if_ready()?;
        self.file.flush()?;
        self.file.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn avc_params() -> VideoParams {
        VideoParams {
            width: 1920,
            height: 1080,
            timescale: 90000,
            sps: vec![0x67, 0x64, 0x00, 0x1f],
            pps: vec![0x68, 0xeb, 0xe3, 0xcb],
            vps: None,
        }
    }

    fn tmp_path(name: &str) -> PathBuf {
        // Fixed per-test name: repeated runs overwrite the same files instead of
        // accumulating a new set per process id. Nothing is ever deleted, so this
        // stays within the repo's no-delete rule.
        std::env::temp_dir().join(format!("livehub-test-{}.mp4", name))
    }

    fn keyframe(dts_ms: i64) -> VideoSample {
        VideoSample {
            dts_ms,
            cts_offset_ms: 0,
            keyframe: true,
            data: vec![0, 0, 0, 2, 0x65, 0x01],
        }
    }

    #[test]
    fn init_segment_contains_ftyp_and_moov() {
        let path = tmp_path("init");
        let w = Mp4Writer::create(&path, avc_params(), None, 2000).unwrap();
        let init = w.init_segment_bytes();
        assert_eq!(&init[4..8], b"ftyp");
        assert!(init.windows(4).any(|x| x == b"moov"));
    }

    #[test]
    fn flush_produces_moof_and_mdat() {
        let path = tmp_path("frag");
        let mut w = Mp4Writer::create(&path, avc_params(), None, 2000).unwrap();
        // 60 frames * 40ms = 2360ms span, comfortably past the 2000ms fragment target.
        for i in 0..60 {
            w.write_sample(&keyframe(i * 40)).unwrap();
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
        for i in 0..60 {
            w.write_sample(&keyframe(i * 40)).unwrap();
        }
        w.flush_if_ready().unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.windows(4).any(|x| x == b"ftyp"));
        assert!(bytes.windows(4).any(|x| x == b"moov"));
        assert!(bytes.windows(4).any(|x| x == b"moof"));
    }

    #[test]
    fn bytes_written_tracks_output_size() {
        let path = tmp_path("bytes");
        let mut w = Mp4Writer::create(&path, avc_params(), None, 2000).unwrap();
        let after_init = w.bytes_written();
        assert!(after_init > 0);
        for i in 0..60 {
            w.write_sample(&keyframe(i * 40)).unwrap();
        }
        w.flush_if_ready().unwrap();
        assert!(w.bytes_written() > after_init);
        assert_eq!(w.bytes_written(), std::fs::metadata(&path).unwrap().len());
    }

    #[test]
    fn hevc_params_include_vps() {
        let mut p = avc_params();
        p.vps = Some(vec![0x40, 0x01, 0x0c, 0x01]);
        let path = tmp_path("hevc");
        assert!(Mp4Writer::create(&path, p, None, 2000).is_ok(), "HEVC VPS must be accepted");
    }

    #[test]
    fn invalid_dimensions_are_rejected() {
        let mut p = avc_params();
        p.width = 0;
        let path = tmp_path("baddim");
        assert!(Mp4Writer::create(&path, p, None, 2000).is_err());
    }
}
