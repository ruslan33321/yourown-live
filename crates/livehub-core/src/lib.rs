pub mod crypto;
pub mod danmaku;
pub mod recorder;

use flate2::write::{GzEncoder, ZlibEncoder};
use flate2::Compression;
use napi_derive::napi;
use std::io::Write;
use std::time::Instant;

use crate::danmaku::{
    decode_bilibili_slice, decode_douyin_slice, decode_douyu_slice, decode_huya_slice,
    encode_bilibili_bytes, encode_douyu_stt_bytes, encode_proto_bytes_field,
    encode_proto_varint_field, tars_write_bytes, tars_write_head, tars_write_int, tars_write_str,
    NativeDanmakuItem,
};

#[napi(object)]
pub struct CoreEngineInfo {
    pub name: String,
    pub version: String,
    pub arch: String,
    pub os: String,
    pub capabilities: Vec<String>,
}

#[napi(object)]
pub struct NativeBenchResult {
    pub iterations: u32,
    pub total_packets: u32,
    pub decoded_messages: u32,
    pub elapsed_ms: f64,
    pub packets_per_sec: u32,
}

#[napi]
pub fn get_core_info() -> CoreEngineInfo {
    CoreEngineInfo {
        name: "livehub-core".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        arch: std::env::consts::ARCH.to_string(),
        os: std::env::consts::OS.to_string(),
        capabilities: vec![
            "bilibili-brotli-zlib".to_string(),
            "douyin-protobuf-gzip".to_string(),
            "huya-tars-zlib".to_string(),
            "douyu-stt".to_string(),
            "danmaku-author-uid".to_string(),
            "superchat-v1".to_string(),
            "wbi-anticode-sign".to_string(),
        ],
    }
}

/// Generates realistic compressed wire packets (Brotli Bilibili + Gzip Protobuf Douyin + Zlib Bilibili + STT Douyu)
/// and benchmarks full wire decompression + binary framing + UTF-8/JSON/Protobuf extraction inside Rust.
#[napi]
pub fn benchmark_native_danmaku(iterations: u32) -> NativeBenchResult {
    let iters = iterations.clamp(50, 5_000);

    // 1. Pre-build realistic Brotli-compressed Bilibili batch (5 messages + 3 gift noise frames)
    let mut bili_inner = Vec::new();
    for i in 0..5 {
        let j = format!(
            r#"{{"cmd":"DANMU_MSG","info":[[0,1,25,16777215],"前排围观四分屏压测弹幕 #{i} 66666",[100{i},"B站水友_{i}"]]}}"#
        );
        bili_inner.extend_from_slice(&encode_bilibili_bytes(5, j.as_bytes()));
    }
    for _ in 0..3 {
        let noise = r#"{"cmd":"SEND_GIFT","data":{"giftName":"辣条","num":1}}"#.as_bytes();
        bili_inner.extend_from_slice(&encode_bilibili_bytes(5, noise));
    }
    let mut bili_brotli_body = Vec::new();
    {
        let mut w = brotli::CompressorWriter::new(&mut bili_brotli_body, 4096, 4, 20);
        let _ = w.write_all(&bili_inner);
    }
    let mut bili_brotli_pkt = Vec::with_capacity(16 + bili_brotli_body.len());
    let plen = (16 + bili_brotli_body.len()) as u32;
    bili_brotli_pkt.extend_from_slice(&plen.to_be_bytes());
    bili_brotli_pkt.extend_from_slice(&16u16.to_be_bytes());
    bili_brotli_pkt.extend_from_slice(&3u16.to_be_bytes());
    bili_brotli_pkt.extend_from_slice(&5u32.to_be_bytes());
    bili_brotli_pkt.extend_from_slice(&1u32.to_be_bytes());
    bili_brotli_pkt.extend_from_slice(&bili_brotli_body);

    // 2. Zlib-compressed Huya Tars WSGPushMessage (uri=1400)
    let mut huya_user = Vec::new();
    tars_write_str(&mut huya_user, 2, "虎牙水友_01");
    tars_write_head(&mut huya_user, 11, 0);
    let mut huya_fmt = Vec::new();
    tars_write_int(&mut huya_fmt, 0, 0x38bdf8);
    tars_write_head(&mut huya_fmt, 11, 0);
    let mut huya_notice = Vec::new();
    tars_write_head(&mut huya_notice, 10, 0);
    huya_notice.extend_from_slice(&huya_user);
    tars_write_str(&mut huya_notice, 3, "虎牙原画直连四屏同看稳如老狗");
    tars_write_head(&mut huya_notice, 10, 6);
    huya_notice.extend_from_slice(&huya_fmt);
    let mut zenc = ZlibEncoder::new(Vec::new(), Compression::fast());
    let _ = zenc.write_all(&huya_notice);
    let zbody = zenc.finish().unwrap_or_default();
    let mut huya_push = Vec::new();
    tars_write_int(&mut huya_push, 1, 1400);
    tars_write_bytes(&mut huya_push, 2, &zbody);
    tars_write_int(&mut huya_push, 4, 1);
    let mut huya_pkt = Vec::new();
    tars_write_int(&mut huya_pkt, 0, 7);
    tars_write_bytes(&mut huya_pkt, 1, &huya_push);

    // 3. Gzipped Douyin Protobuf PushFrame (4 chat messages + ACK)
    let mut dy_resp = Vec::new();
    for i in 0..4 {
        let mut user = Vec::new();
        encode_proto_bytes_field(&mut user, 3, format!("抖音观众_{}", i).as_bytes());
        let mut chat = Vec::new();
        encode_proto_bytes_field(&mut chat, 2, &user);
        encode_proto_bytes_field(&mut chat, 3, "左屏看比赛右屏刷抖音丝滑不卡".as_bytes());
        let mut msg = Vec::new();
        encode_proto_bytes_field(&mut msg, 1, b"WebcastChatMessage");
        encode_proto_bytes_field(&mut msg, 2, &chat);
        encode_proto_bytes_field(&mut dy_resp, 1, &msg);
    }
    encode_proto_bytes_field(&mut dy_resp, 5, b"internal_ext:bench");
    encode_proto_varint_field(&mut dy_resp, 9, 1);
    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    let _ = gz.write_all(&dy_resp);
    let gz_body = gz.finish().unwrap_or_default();
    let mut dy_frame = Vec::new();
    encode_proto_varint_field(&mut dy_frame, 2, 100_001);
    encode_proto_bytes_field(&mut dy_frame, 8, &gz_body);

    // 4. Douyu STT sticky packet (4 chat + 2 uenter noise)
    let mut douyu_pkt = Vec::new();
    for i in 0..4 {
        douyu_pkt.extend_from_slice(&encode_douyu_stt_bytes(&format!(
            "type@=chatmsg/rid@=9999/nn@=斗鱼水友_{i}/txt@=这波团战无敌了@S666/col@=2/"
        )));
    }
    for _ in 0..2 {
        douyu_pkt.extend_from_slice(&encode_douyu_stt_bytes("type@=uenter/rid@=9999/nn@=路人/"));
    }

    let started = Instant::now();
    let mut decoded_count: u32 = 0;
    let mut scratch: Vec<NativeDanmakuItem> = Vec::with_capacity(24);

    for _ in 0..iters {
        scratch.clear();
        decode_bilibili_slice(&bili_brotli_pkt, 0, &mut scratch);
        decode_huya_slice(&huya_pkt, &mut scratch);
        decode_douyu_slice(&douyu_pkt, &mut scratch);
        let (_ack, dy_msgs) = decode_douyin_slice(&dy_frame, true);
        // 抖音那一路是独立返回的（不写进 scratch），必须与 scratch.len() 同时累加；
        // 早期实现误把 dy_msgs.len() 与 scratch.len() 相加却漏掉其本身，导致每轮少算抖音消息。
        decoded_count = decoded_count
            .saturating_add(scratch.len() as u32)
            .saturating_add(dy_msgs.len() as u32);
    }

    let elapsed_sec = started.elapsed().as_secs_f64();
    let elapsed_ms = (elapsed_sec * 1000.0 * 100.0).round() / 100.0;
    let total_packets = iters.saturating_mul(4);
    let packets_per_sec = if elapsed_sec > 0.0 {
        (total_packets as f64 / elapsed_sec).round() as u32
    } else {
        total_packets
    };

    NativeBenchResult {
        iterations: iters,
        total_packets,
        decoded_messages: decoded_count,
        elapsed_ms,
        packets_per_sec,
    }
}
