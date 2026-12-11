import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import type { CoreBenchmarkComparison, RustCoreStatus } from '../shared/types';
import { recordDiagnostic } from './diagnostics';

export interface NativeDanmakuItem {
  user: string;
  text: string;
  color?: string;
  uid?: string;
}

export interface NativeSuperChatItem {
  id?: string;
  user: string;
  text: string;
  uid?: string;
  price?: number;
  durationSec?: number;
  remainSec?: number;
  ts?: number;
  expiresAt?: number;
  headerColor?: string;
  isJpn?: boolean;
}

export interface NativeFrameDecodeResult {
  messages: NativeDanmakuItem[];
  superChats: NativeSuperChatItem[];
  deletedSuperChatIds: string[];
  huyaBoardRefreshHint?: boolean;
}

export interface DouyinDecodeResult {
  ackFrame?: Buffer;
  messages: NativeDanmakuItem[];
}

export interface LiveHubNativeBinding {
  getCoreInfo(): {
    name: string;
    version: string;
    arch: string;
    os: string;
    capabilities: string[];
  };
  benchmarkNativeDanmaku(iterations: number): {
    iterations: number;
    totalPackets: number;
    decodedMessages: number;
    elapsedMs: number;
    packetsPerSec: number;
  };
  md5Hex(input: string): string;
  signBilibiliWbi(
    params: Record<string, string>,
    imgKey: string,
    subKey: string,
    wtsSec: number
  ): string;
  buildHuyaAnticode(
    streamName: string,
    rawAntiCode: string,
    nowMs: number,
    randOffset: number,
    ratioBitrate?: string | null,
    codec?: string | null
  ): string;
  encodeDouyuStt(body: string): Buffer;
  decodeDouyuFrame(buf: Buffer): NativeDanmakuItem[];
  decodeDouyuFrameV2?: (buf: Buffer) => NativeFrameDecodeResult;
  encodeBilibiliPacket(op: number, body: Buffer): Buffer;
  decodeBilibiliPacket(buf: Buffer): NativeDanmakuItem[];
  decodeBilibiliPacketV2?: (buf: Buffer) => NativeFrameDecodeResult;
  encodeHuyaJoin(ayyuid: string): Buffer;
  encodeHuyaHb(): Buffer;
  decodeHuyaFrame(buf: Buffer): NativeDanmakuItem[];
  decodeHuyaFrameV2?: (buf: Buffer) => NativeFrameDecodeResult;
  encodeDouyinHb(): Buffer;
  decodeDouyinFrame(buf: Buffer, parseMessages: boolean): DouyinDecodeResult;
  startRecording(opts: NativeRecordOptions): Promise<void>;
  stopRecording(id: string): void;
  awaitRecordingFinalized(id: string, timeoutMs?: number): Promise<NativeRecordingResult | null>;
  isRecordingActive(id: string): boolean;
  getRecordingStatus(id: string): NativeRecordingStatus | null;
  recoverPendingRecordings(dir: string): NativePendingRecording[];
}

export interface NativeRecordOptions {
  id: string;
  url: string;
  /** napi-rs maps `Option<String>` from `undefined`; `null` is a type error. */
  fallbackUrl?: string;
  referer: string;
  userAgent: string;
  cookie?: string;
  outputDir: string;
  fileName: string;
}

export interface NativeRecordingResult {
  filePath: string;
  durationMs: number;
  bytes: number;
  interrupted: boolean;
  codec: string;
}

export interface NativeRecordingStatus {
  state: string;
  durationMs: number;
  bytes: number;
  lastError?: string | null;
}

export interface NativePendingRecording {
  filePath: string;
  sizeBytes: number;
}

let cachedBinding: LiveHubNativeBinding | null | undefined;
let cachedStatus: RustCoreStatus | null = null;

function resolveCandidatePaths(): string[] {
  const arch = process.arch;
  const fileNames =
    process.platform === 'win32' && arch === 'x64'
      ? [
          'livehub-core.win32-x64-msvc.node',
          'livehub-core.win32-x64-gnu.node',
          `livehub-core.${process.platform}-${arch}.node`,
        ]
      : process.platform === 'win32' && arch === 'arm64'
        ? ['livehub-core.win32-arm64-msvc.node', `livehub-core.${process.platform}-${arch}.node`]
        : [`livehub-core.${process.platform}-${arch}.node`];

  const baseDirs = [
    path.join(__dirname, '..', 'native'),
    path.join(__dirname, '..', '..', 'src', 'native'),
  ];

  const out: string[] = [];
  for (const dir of baseDirs) {
    const unpackedDir = dir.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    for (const fn of fileNames) {
      if (unpackedDir !== dir) {
        out.push(path.join(unpackedDir, fn));
      }
      out.push(path.join(dir, fn));
    }
  }
  return out;
}

export function getNativeCore(): LiveHubNativeBinding | null {
  if (process.env.LIVEHUB_DISABLE_NATIVE === '1') {
    cachedBinding = null;
    cachedStatus = { active: false, name: 'js-fallback', capabilities: [] };
    return null;
  }
  if (cachedBinding !== undefined) {
    return cachedBinding;
  }

  const nativeRequire = createRequire(__filename);
  const candidates = resolveCandidatePaths();
  let lastErr = '';

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const mod = nativeRequire(candidate) as LiveHubNativeBinding;
      const requiredFns: Array<keyof LiveHubNativeBinding> = [
        'getCoreInfo',
        'benchmarkNativeDanmaku',
        'signBilibiliWbi',
        'buildHuyaAnticode',
        'encodeDouyuStt',
        'decodeDouyuFrame',
        'encodeBilibiliPacket',
        'decodeBilibiliPacket',
        'encodeHuyaJoin',
        'encodeHuyaHb',
        'decodeHuyaFrame',
        'encodeDouyinHb',
        'decodeDouyinFrame',
      ];
      for (const fn of requiredFns) {
        if (typeof mod[fn] !== 'function') {
          throw new Error(`原生模块缺少导出函数 ${String(fn)}`);
        }
      }
      const info = mod.getCoreInfo();
      cachedBinding = mod;
      cachedStatus = {
        active: true,
        name: info.name,
        version: info.version,
        arch: `${info.os}-${info.arch}`,
        capabilities: info.capabilities,
        addonFile: path.basename(candidate),
      };
      recordDiagnostic(
        'info',
        'system',
        `Rust 原生核心已激活：${info.name} v${info.version} (${path.basename(candidate)} · ${info.capabilities.length} 项二进制管线)`
      );
      return cachedBinding;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  cachedBinding = null;
  cachedStatus = {
    active: false,
    name: 'js-fallback',
    capabilities: [],
  };
  recordDiagnostic(
    'warn',
    'system',
    lastErr
      ? `Rust 原生核心加载失败，已自动回退 Node.js 管线：${lastErr}`
      : '未检测到预编译 Rust .node 模块，当前使用 Node.js 兼容管线'
  );
  return null;
}

export function getRustCoreStatus(): RustCoreStatus {
  if (!cachedStatus) {
    getNativeCore();
  }
  return (
    cachedStatus ?? {
      active: false,
      name: 'js-fallback',
      capabilities: [],
    }
  );
}

// ==================== Fair Side-by-Side JS Baseline Benchmark ====================

function jsPackBilibili(op: number, body: Buffer): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16 + body.length, 0);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(1, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, body]);
}

function jsPackDouyu(str: string): Buffer {
  const body = Buffer.from(`${str}\0`, 'utf-8');
  const head = Buffer.alloc(12);
  head.writeUInt32LE(body.length + 8, 0);
  head.writeUInt32LE(body.length + 8, 4);
  head.writeUInt16LE(689, 8);
  return Buffer.concat([head, body]);
}

function jsEncodeVarint(n: number): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function jsEncodeProtoBytes(fieldNum: number, bytes: Buffer): Buffer {
  return Buffer.concat([
    jsEncodeVarint((fieldNum << 3) | 2),
    jsEncodeVarint(bytes.length),
    bytes,
  ]);
}

function jsEncodeProtoVarint(fieldNum: number, val: number): Buffer {
  return Buffer.concat([jsEncodeVarint(fieldNum << 3), jsEncodeVarint(val)]);
}

function jsReadVarint(buf: Buffer, offset: number): { val: bigint; next: number } {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return { val, next: pos };
}

function jsParseProto(buf: Buffer): Array<{ fieldNum: number; val?: bigint; buf?: Buffer }> {
  const fields: Array<{ fieldNum: number; val?: bigint; buf?: Buffer }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = jsReadVarint(buf, pos);
    if (tagRes.next <= pos) break;
    pos = tagRes.next;
    const fieldNum = Number(tagRes.val >> 3n);
    const wireType = Number(tagRes.val & 7n);
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const v = jsReadVarint(buf, pos);
      pos = v.next;
      fields.push({ fieldNum, val: v.val });
    } else if (wireType === 2) {
      const l = jsReadVarint(buf, pos);
      pos = l.next;
      const len = Number(l.val);
      if (len < 0 || pos + len > buf.length) break;
      fields.push({ fieldNum, buf: buf.subarray(pos, pos + len) });
      pos += len;
    } else {
      break;
    }
  }
  return fields;
}

export function runHybridDanmakuBenchmark(rawIterations = 1000): CoreBenchmarkComparison {
  const safeRaw = Number.isFinite(rawIterations) ? Number(rawIterations) : 1000;
  const iterations = Math.max(100, Math.min(2_000, Math.round(safeRaw)));
  const native = getNativeCore();

  // Construct identical synthetic packets for JS baseline timing
  const biliInnerParts: Buffer[] = [];
  for (let i = 0; i < 5; i++) {
    biliInnerParts.push(
      jsPackBilibili(
        5,
        Buffer.from(
          `{"cmd":"DANMU_MSG","info":[[0,1,25,16777215],"前排围观四分屏压测弹幕 #${i} 66666",[100${i},"B站水友_${i}"]]}`
        )
      )
    );
  }
  for (let i = 0; i < 3; i++) {
    biliInnerParts.push(
      jsPackBilibili(5, Buffer.from('{"cmd":"SEND_GIFT","data":{"giftName":"辣条","num":1}}'))
    );
  }
  const biliInner = Buffer.concat(biliInnerParts);

  const brotliBody = zlib.brotliCompressSync(biliInner, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
  });
  const biliBrotliHead = Buffer.alloc(16);
  biliBrotliHead.writeUInt32BE(16 + brotliBody.length, 0);
  biliBrotliHead.writeUInt16BE(16, 4);
  biliBrotliHead.writeUInt16BE(3, 6);
  biliBrotliHead.writeUInt32BE(5, 8);
  biliBrotliHead.writeUInt32BE(1, 12);
  const biliBrotliPkt = Buffer.concat([biliBrotliHead, brotliBody]);

  // 2. Huya Tars + Zlib packet (matching Rust benchmark packet 1:1)
  const tarsHead = (type: number, tag: number) =>
    tag < 15 ? Buffer.from([(tag << 4) | type]) : Buffer.from([(15 << 4) | type, tag]);
  const tarsInt = (tag: number, val: number) => {
    if (val === 0) return tarsHead(12, tag);
    if (val >= -128 && val <= 127) {
      const b = Buffer.alloc(1);
      b.writeInt8(val);
      return Buffer.concat([tarsHead(0, tag), b]);
    }
    if (val >= -32768 && val <= 32767) {
      const b = Buffer.alloc(2);
      b.writeInt16BE(val);
      return Buffer.concat([tarsHead(1, tag), b]);
    }
    const b = Buffer.alloc(4);
    b.writeInt32BE(val);
    return Buffer.concat([tarsHead(2, tag), b]);
  };
  const tarsStr = (tag: number, s: string) => {
    const b = Buffer.from(s, 'utf-8');
    return Buffer.concat([tarsHead(6, tag), Buffer.from([b.length]), b]);
  };
  const tarsBytes = (tag: number, b: Buffer) =>
    Buffer.concat([tarsHead(13, tag), tarsHead(0, 0), tarsInt(0, b.length), b]);

  const huyaUser = Buffer.concat([tarsStr(2, '虎牙水友_01'), tarsHead(11, 0)]);
  const huyaFmt = Buffer.concat([tarsInt(0, 0x38bdf8), tarsHead(11, 0)]);
  const huyaNotice = Buffer.concat([
    tarsHead(10, 0),
    huyaUser,
    tarsStr(3, '虎牙原画直连四屏同看稳如老狗'),
    tarsHead(10, 6),
    huyaFmt,
  ]);
  const huyaZbody = zlib.deflateSync(huyaNotice, { level: 1 });
  const huyaPush = Buffer.concat([
    tarsInt(1, 1400),
    tarsBytes(2, huyaZbody),
    tarsInt(4, 1),
  ]);
  const huyaPkt = Buffer.concat([tarsInt(0, 7), tarsBytes(1, huyaPush)]);

  const tarsReadFieldsJs = (buf: Buffer): Map<number, number | string | Buffer> => {
    const map = new Map<number, number | string | Buffer>();
    let pos = 0;
    const rHead = () => {
      if (pos >= buf.length) return { type: 11, tag: 0 };
      const b = buf[pos++];
      const type = b & 0x0f;
      let tag = (b & 0xf0) >> 4;
      if (tag === 15 && pos < buf.length) tag = buf[pos++];
      return { type, tag };
    };
    const rInt = (t: number) => {
      if (t === 12) return 0;
      if (t === 0) return buf.readInt8(pos++);
      if (t === 1) {
        const v = buf.readInt16BE(pos);
        pos += 2;
        return v;
      }
      const v = buf.readInt32BE(pos);
      pos += 4;
      return v;
    };
    while (pos < buf.length) {
      const { type, tag } = rHead();
      if (type === 11) break;
      if (type === 0 || type === 1 || type === 2 || type === 12) {
        map.set(tag, rInt(type));
      } else if (type === 6) {
        const l = buf[pos++];
        map.set(tag, buf.subarray(pos, pos + l).toString('utf-8'));
        pos += l;
      } else if (type === 13) {
        rHead();
        const lh = rHead();
        const l = rInt(lh.type);
        map.set(tag, buf.subarray(pos, pos + l));
        pos += l;
      } else if (type === 10) {
        const start = pos;
        let depth = 1;
        while (pos < buf.length && depth > 0) {
          const h = rHead();
          if (h.type === 10) depth++;
          else if (h.type === 11) depth--;
          else if (h.type === 6) pos += 1 + buf[pos];
          else if (h.type === 0 || h.type === 1 || h.type === 2 || h.type === 12) rInt(h.type);
        }
        map.set(tag, buf.subarray(start, pos - 1));
      } else {
        break;
      }
    }
    return map;
  };

  const dyRespParts: Buffer[] = [];
  for (let i = 0; i < 4; i++) {
    const u = jsEncodeProtoBytes(3, Buffer.from(`抖音观众_${i}`));
    const c = Buffer.concat([
      jsEncodeProtoBytes(2, u),
      jsEncodeProtoBytes(3, Buffer.from('左屏看比赛右屏刷抖音丝滑不卡')),
    ]);
    const m = Buffer.concat([
      jsEncodeProtoBytes(1, Buffer.from('WebcastChatMessage')),
      jsEncodeProtoBytes(2, c),
    ]);
    dyRespParts.push(jsEncodeProtoBytes(1, m));
  }
  dyRespParts.push(jsEncodeProtoBytes(5, Buffer.from('internal_ext:bench')));
  dyRespParts.push(jsEncodeProtoVarint(9, 1));
  const dyGz = zlib.gzipSync(Buffer.concat(dyRespParts), { level: 1 });
  const dyFrame = Buffer.concat([jsEncodeProtoVarint(2, 100001), jsEncodeProtoBytes(8, dyGz)]);

  const douyuParts: Buffer[] = [];
  for (let i = 0; i < 4; i++) {
    douyuParts.push(
      jsPackDouyu(`type@=chatmsg/rid@=9999/nn@=斗鱼水友_${i}/txt@=这波团战无敌了@S666/col@=2/`)
    );
  }
  douyuParts.push(jsPackDouyu('type@=uenter/rid@=9999/nn@=路人/'));
  douyuParts.push(jsPackDouyu('type@=uenter/rid@=9999/nn@=路人/'));
  const douyuPkt = Buffer.concat(douyuParts);

  const biliSig = Buffer.from('"DANMU_MSG');
  const douyuSig = Buffer.from('chatmsg/');
  const dySig = Buffer.from('WebcastChatMessage');

  const decodeBiliJs = (buf: Buffer): number => {
    let count = 0;
    let off = 0;
    while (off + 16 <= buf.length) {
      const plen = buf.readUInt32BE(off);
      const hlen = buf.readUInt16BE(off + 4);
      const ver = buf.readUInt16BE(off + 6);
      const op = buf.readUInt32BE(off + 8);
      if (plen < 16 || off + plen > buf.length) break;
      const body = buf.subarray(off + hlen, off + plen);
      off += plen;
      if (op === 5) {
        if (ver === 2) count += decodeBiliJs(zlib.inflateSync(body));
        else if (ver === 3) count += decodeBiliJs(zlib.brotliDecompressSync(body));
        else if (body.includes(biliSig)) {
          const j = JSON.parse(body.toString('utf-8')) as { info?: unknown[] };
          if (Array.isArray(j.info) && j.info[1]) count += 1;
        }
      }
    }
    return count;
  };

  let jsDecoded = 0;
  const jsStart = performance.now();
  for (let iter = 0; iter < iterations; iter++) {
    jsDecoded += decodeBiliJs(biliBrotliPkt);

    const hcf = tarsReadFieldsJs(huyaPkt);
    const hvData = hcf.get(1);
    if (Buffer.isBuffer(hvData)) {
      const hpf = tarsReadFieldsJs(hvData);
      const rawPay = hpf.get(2);
      if (Buffer.isBuffer(rawPay)) {
        const inflated = zlib.inflateSync(rawPay);
        const notice = tarsReadFieldsJs(inflated);
        const userBuf = notice.get(0);
        const content = notice.get(3);
        if (Buffer.isBuffer(userBuf)) tarsReadFieldsJs(userBuf);
        if (typeof content === 'string' && content.replace(/\s+/g, ' ').trim()) {
          jsDecoded += 1;
        }
      }
    }

    let off = 0;
    while (off + 12 <= douyuPkt.length) {
      const len = douyuPkt.readUInt32LE(off);
      if (len < 8 || off + 4 + len > douyuPkt.length) break;
      const slice = douyuPkt.subarray(off + 12, off + 4 + len - 1);
      off += 4 + len;
      if (!slice.includes(douyuSig)) continue;
      const txt = slice.toString('utf-8');
      if (txt.includes('type@=chatmsg/')) {
        const nick = (txt.match(/\/nn@=([^/]*)/)?.[1] || '').replace(/@S/g, '/').replace(/@A/g, '@');
        const content = (txt.match(/\/txt@=([^/]*)/)?.[1] || '')
          .replace(/@S/g, '/')
          .replace(/@A/g, '@')
          .replace(/\s+/g, ' ')
          .trim();
        if (nick && content) jsDecoded += 1;
      }
    }

    const ff = jsParseProto(dyFrame);
    const logId = Number(ff.find((f) => f.fieldNum === 2)?.val ?? 0n);
    const raw = ff.find((f) => f.fieldNum === 8)?.buf;
    if (raw) {
      const unz = zlib.gunzipSync(raw);
      const rf = jsParseProto(unz);
      const ext = rf.find((f) => f.fieldNum === 5)?.buf;
      const needAck = rf.find((f) => f.fieldNum === 9)?.val;
      if (needAck && ext) {
        void Buffer.concat([
          jsEncodeProtoVarint(2, logId),
          jsEncodeProtoBytes(7, Buffer.from('ack')),
          jsEncodeProtoBytes(8, ext),
        ]);
      }
      for (const f of rf) {
        if (f.fieldNum === 1 && f.buf && f.buf.includes(dySig)) {
          const mf = jsParseProto(f.buf);
          const payload = mf.find((x) => x.fieldNum === 2)?.buf;
          if (payload) {
            const cf = jsParseProto(payload);
            const userBuf = cf.find((x) => x.fieldNum === 2)?.buf;
            if (userBuf) jsParseProto(userBuf);
            const c = cf.find((x) => x.fieldNum === 3)?.buf?.toString('utf-8');
            if (c && c.replace(/\s+/g, ' ').trim()) jsDecoded += 1;
          }
        }
      }
    }
  }
  const jsMs = Math.round((performance.now() - jsStart) * 100) / 100;

  let rustMs: number | null = null;
  let speedup: number | null = null;
  let decodedMessages = jsDecoded;
  const totalPackets = iterations * 4;

  if (native) {
    const res = native.benchmarkNativeDanmaku(iterations);
    rustMs = res.elapsedMs;
    if (res.decodedMessages !== jsDecoded) {
      recordDiagnostic(
        'warn',
        'system',
        `微基准消息计数不一致（Rust=${res.decodedMessages}, JS=${jsDecoded}）`
      );
    }
    decodedMessages = res.decodedMessages;
    speedup = rustMs > 0 ? Math.round((jsMs / rustMs) * 100) / 100 : null;
    recordDiagnostic(
      'info',
      'system',
      `弹幕协议微基准完成（${totalPackets} 个合成压缩帧 / ${decodedMessages} 条弹幕）：Rust ${rustMs}ms vs Node.js ${jsMs}ms（${speedup ?? '-'}×）`
    );
  }

  return {
    rustActive: Boolean(native),
    iterations,
    totalPackets,
    decodedMessages,
    rustMs,
    jsMs,
    speedup,
  };
}
