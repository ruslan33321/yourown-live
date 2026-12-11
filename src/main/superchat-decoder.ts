import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  DEFAULT_SUPER_CHAT_DURATION_SEC,
  normalizeSuperChatPrice,
  normalizeSuperChatText,
  sanitizeHexColor,
} from '../shared/superchat';

const inflateAsync = promisify(zlib.inflate);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

const MAX_INFLATED_BYTES = 4 * 1024 * 1024;
const MAX_BILI_PACKET_DEPTH = 4;
const MAX_NORMAL_MESSAGES_PER_PACKET = 200;
const MAX_SUPER_CHATS_PER_PACKET = 50;
const MAX_TARS_DEPTH = 16;

const DOUYU_CHAT_SIG = Buffer.from('chatmsg/');
const HUYA_HEADLINE_SC_RE = /[（(]来自.+上头条[）)]/;
const DOUYU_VOICE_TRLT_SIG = Buffer.from('voice_trlt/');
const BILI_DANMU_SIG = Buffer.from('"DANMU_MSG');
const BILI_SC_SIG = Buffer.from('"SUPER_CHAT_MESSAGE');

const DOUYU_COLORS: Record<string, string> = {
  '1': '#ff4d4f',
  '2': '#38bdf8',
  '3': '#4ade80',
  '4': '#fb923c',
  '5': '#c084fc',
  '6': '#f472b6',
};

export interface DecodedDanmakuItem {
  user: string;
  text: string;
  color?: string;
  uid?: string | number;
}

export interface DecodedSuperChatUpsert {
  id?: string;
  user: string;
  text: string;
  uid?: string | number;
  price?: number;
  durationSec?: number;
  ts?: number;
  expiresAt?: number;
  bgColor?: string;
  headerColor?: string;
  isJpn?: boolean;
}

export interface DecodedFrameBatch {
  messages: DecodedDanmakuItem[];
  superChats: DecodedSuperChatUpsert[];
  deletedSuperChatIds: string[];
  huyaBoardRefreshHint?: boolean;
}

function createEmptyBatch(): DecodedFrameBatch {
  return { messages: [], superChats: [], deletedSuperChatIds: [] };
}

function parsePositiveInt(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

function parseTimestampMs(raw: unknown): number | undefined {
  const n = parsePositiveInt(raw);
  if (!n) return undefined;
  // Seconds vs milliseconds heuristic
  return n < 10_000_000_000 ? n * 1000 : n;
}

function parseFenToYuan(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return normalizeSuperChatPrice(n / 100);
}

// ==================== 1. Douyu Recursive STT Decoder ====================

/**
 * Single-pass STT unescape: preserves multi-layer escaping (`@AS` -> `@S` on outer pass, `/` on inner pass).
 */
export function unescapeDouyuSttOnce(raw: string): string {
  if (!raw.includes('@')) return raw;
  return raw.replace(/@([AS])/g, (_m, ch: string) => (ch === 'S' ? '/' : '@'));
}

export function parseDouyuSttObject(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  const parts = raw.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    const eq = seg.indexOf('@=');
    if (eq <= 0) continue;
    const key = unescapeDouyuSttOnce(seg.slice(0, eq));
    const val = unescapeDouyuSttOnce(seg.slice(eq + 2));
    out[key] = val;
  }
  return out;
}

export function parseDouyuSttArray(raw: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const parts = raw.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    out.push(unescapeDouyuSttOnce(seg));
  }
  return out;
}

export function decodeDouyuFrameWithSc(buf: Buffer, nowMs = Date.now()): DecodedFrameBatch {
  const batch = createEmptyBatch();
  let off = 0;

  while (off + 12 <= buf.length) {
    const len = buf.readUInt32LE(off);
    if (len < 8 || off + 4 + len > buf.length) break;
    const end = off + 4 + len;
    const payloadEnd = end > off + 12 && buf[end - 1] === 0 ? end - 1 : end;
    const rawSlice = buf.subarray(off + 12, payloadEnd);
    off = end;

    if (!rawSlice.includes(DOUYU_CHAT_SIG) && !rawSlice.includes(DOUYU_VOICE_TRLT_SIG)) {
      continue;
    }

    const txt = rawSlice.toString('utf-8');
    const obj = parseDouyuSttObject(txt);
    const msgType = obj.type;

    if (msgType === 'chatmsg') {
      if (batch.messages.length >= MAX_NORMAL_MESSAGES_PER_PACKET) continue;
      const content = (obj.txt || '').replace(/\s+/g, ' ').trim();
      if (!content) continue;
      batch.messages.push({
        user: (obj.nn || '').trim(),
        text: content,
        color: DOUYU_COLORS[obj.col || ''],
        uid: obj.uid,
      });
      continue;
    }

    if (msgType === 'comm_chatmsg') {
      if (batch.superChats.length >= MAX_SUPER_CHATS_PER_PACKET) continue;
      const nested = obj.chatmsg ? parseDouyuSttObject(obj.chatmsg) : {};
      const text = normalizeSuperChatText(
        nested.txt || nested.content || obj.txt || obj.content || ''
      );
      if (!text) continue;
      const user = (nested.nn || obj.nn || '').trim();
      const price = parseFenToYuan(obj.cprice || obj.price || nested.cprice);
      const startMs = parseTimestampMs(obj.now) ?? nowMs;
      const durationSec = parsePositiveInt(obj.cet) ?? DEFAULT_SUPER_CHAT_DURATION_SEC;
      const rawId = obj.cid || nested.cid || obj.id || '';
      batch.superChats.push({
        ...(rawId ? { id: `douyu:${rawId}` } : {}),
        user,
        text,
        uid: nested.uid || obj.uid,
        price,
        durationSec,
        ts: startMs,
        expiresAt: startMs + durationSec * 1000,
      });
      continue;
    }

    if (msgType === 'voice_trlt') {
      const listRaw = obj.list || '';
      const rawEntries = parseDouyuSttArray(listRaw);
      // Real Douyu STT arrays double-escape elements (`@AA=`, `@AS`), so each element after 1st unescape has `@=` and `/`.
      // If a simplified 1-level payload is passed, treat `listRaw` itself as a single object.
      const candidateObjects =
        rawEntries.some((el) => el.includes('@=') && el.includes('/'))
          ? rawEntries.map((el) => parseDouyuSttObject(el))
          : listRaw.includes('@=')
            ? [parseDouyuSttObject(listRaw)]
            : [];
      for (const item of candidateObjects) {
        if (batch.superChats.length >= MAX_SUPER_CHATS_PER_PACKET) break;
        const text = normalizeSuperChatText(item.content || item.txt || '');
        if (!text) continue;
        const user = (item.un || item.nn || '').trim();
        const price = parseFenToYuan(item.realPrice || item.price);
        const startMs = parseTimestampMs(item.acptime) ?? nowMs;
        const endMs = parseTimestampMs(item.etime);
        const durationSec =
          endMs && endMs > startMs
            ? Math.max(1, Math.round((endMs - startMs) / 1000))
            : DEFAULT_SUPER_CHAT_DURATION_SEC;
        const rawId = item.id || item.chatId || item.cid || '';
        batch.superChats.push({
          ...(rawId ? { id: `douyu:vt:${rawId}` } : {}),
          user,
          text,
          uid: item.uid,
          price,
          durationSec,
          ts: startMs,
          expiresAt: endMs && endMs > startMs ? endMs : startMs + durationSec * 1000,
        });
      }
    }
  }

  return batch;
}

// ==================== 2. Bilibili SuperChat + Danmaku Decoder ====================

interface BiliScPayload {
  id?: string | number;
  message?: string;
  uid?: string | number;
  price?: number | string;
  time?: number | string;
  start_time?: number | string;
  end_time?: number | string;
  background_color?: string;
  background_bottom_color?: string;
  background_price_color?: string;
  user_info?: { uname?: string };
}

function parseBilibiliScPayload(
  data: BiliScPayload | undefined,
  nowMs: number,
  isJpn: boolean
): DecodedSuperChatUpsert | null {
  if (!data) return null;
  const text = normalizeSuperChatText(data.message || '');
  if (!text) return null;
  const user = String(data.user_info?.uname || '').trim();
  const price = normalizeSuperChatPrice(data.price);
  const rawId = data.id !== undefined && data.id !== null ? String(data.id).trim() : '';
  const startMs = parseTimestampMs(data.start_time) ?? nowMs;
  const endMs = parseTimestampMs(data.end_time);
  const timeSec = parsePositiveInt(data.time);
  const durationSec =
    timeSec ??
    (endMs && endMs > startMs
      ? Math.max(1, Math.round((endMs - startMs) / 1000))
      : DEFAULT_SUPER_CHAT_DURATION_SEC);
  const expiresAt = endMs && endMs > 0 ? endMs : startMs + durationSec * 1000;
  // Bilibili background_bottom_color / background_price_color are saturated dark-friendly accent colors
  const headerColor = sanitizeHexColor(data.background_bottom_color || data.background_price_color);
  return {
    ...(rawId ? { id: `bili:${rawId}` } : {}),
    user,
    text,
    uid: data.uid,
    price,
    durationSec,
    ts: startMs,
    expiresAt,
    ...(headerColor ? { headerColor } : {}),
    isJpn,
  };
}

export function parseBilibiliSuperChatListResponse(
  json: unknown,
  nowMs = Date.now()
): DecodedSuperChatUpsert[] {
  const list = (json as { data?: { list?: BiliScPayload[] } } | null | undefined)?.data?.list;
  if (!Array.isArray(list)) return [];
  const out: DecodedSuperChatUpsert[] = [];
  for (const raw of list) {
    if (out.length >= MAX_SUPER_CHATS_PER_PACKET) break;
    const item = parseBilibiliScPayload(raw, nowMs, false);
    if (item) out.push(item);
  }
  return out;
}

export async function decodeBilibiliPacketWithSc(
  buf: Buffer,
  nowMs = Date.now()
): Promise<DecodedFrameBatch> {
  const batch = createEmptyBatch();
  const budget = { remaining: MAX_INFLATED_BYTES };

  const walk = async (slice: Buffer, depth: number): Promise<void> => {
    let off = 0;
    while (off + 16 <= slice.length) {
      const plen = slice.readUInt32BE(off);
      const hlen = slice.readUInt16BE(off + 4);
      const ver = slice.readUInt16BE(off + 6);
      const op = slice.readUInt32BE(off + 8);
      if (plen < 16 || hlen < 16 || plen < hlen || off + plen > slice.length) break;
      const body = slice.subarray(off + hlen, off + plen);
      off += plen;

      if (op !== 5) continue;
      if (ver === 2 || ver === 3) {
        if (depth >= MAX_BILI_PACKET_DEPTH || budget.remaining <= 0) continue;
        try {
          const decompress = ver === 2 ? inflateAsync : brotliDecompressAsync;
          const inflated = await decompress(body, { maxOutputLength: budget.remaining });
          budget.remaining -= inflated.length;
          await walk(inflated, depth + 1);
        } catch {
          // Ignore malformed or over-budget compressed frames
        }
        continue;
      }

      if (!body.includes(BILI_DANMU_SIG) && !body.includes(BILI_SC_SIG)) {
        continue;
      }

      try {
        const j = JSON.parse(body.toString('utf-8')) as {
          cmd?: string;
          info?: unknown[];
          data?: BiliScPayload & { ids?: Array<string | number> };
        };
        const cmd = String(j.cmd || '');
        if ((cmd === 'DANMU_MSG' || cmd.startsWith('DANMU_MSG:')) && Array.isArray(j.info)) {
          if (batch.messages.length >= MAX_NORMAL_MESSAGES_PER_PACKET) continue;
          const text = String(j.info[1] || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          const userArr = Array.isArray(j.info[2]) ? j.info[2] : [];
          const metaArr = Array.isArray(j.info[0]) ? j.info[0] : [];
          const nick = String(userArr[1] || '').trim();
          const decColor = Number(metaArr[3] || 0);
          const hexColor =
            decColor && decColor !== 16777215
              ? `#${(decColor & 0xffffff).toString(16).padStart(6, '0')}`
              : undefined;
          const uid = userArr[0];
          batch.messages.push({
            user: nick,
            text,
            color: hexColor,
            uid: typeof uid === 'string' || typeof uid === 'number' ? uid : undefined,
          });
        } else if (cmd === 'SUPER_CHAT_MESSAGE' || cmd === 'SUPER_CHAT_MESSAGE_JPN') {
          if (batch.superChats.length >= MAX_SUPER_CHATS_PER_PACKET) continue;
          const sc = parseBilibiliScPayload(j.data, nowMs, cmd === 'SUPER_CHAT_MESSAGE_JPN');
          if (sc) batch.superChats.push(sc);
        } else if (cmd === 'SUPER_CHAT_MESSAGE_DELETE' && Array.isArray(j.data?.ids)) {
          for (const id of j.data.ids) {
            const cleanId = String(id ?? '').trim();
            if (cleanId) batch.deletedSuperChatIds.push(`bili:${cleanId}`);
          }
        }
      } catch {
        // Ignore malformed JSON frames
      }
    }
  };

  await walk(buf, 0);
  return batch;
}

// ==================== 3. Huya Tars (cmd=7 & cmd=22, uri=1400 & uri=2001314) ====================

type TarsValue = number | bigint | string | Buffer | TarsValue[];

function tarsReadHead(buf: Buffer, pos: number): { type: number; tag: number; next: number } | null {
  if (pos >= buf.length) return null;
  const b = buf[pos];
  const type = b & 0x0f;
  let tag = (b >> 4) & 0x0f;
  pos += 1;
  if (tag === 15) {
    if (pos >= buf.length) return null;
    tag = buf[pos];
    pos += 1;
  }
  return { type, tag, next: pos };
}

function tarsReadIntVal(
  buf: Buffer,
  pos: number,
  type: number
): { val: number | bigint; next: number } | null {
  if (type === 12) return { val: 0, next: pos };
  if (type === 0) {
    if (pos + 1 > buf.length) return null;
    return { val: buf.readInt8(pos), next: pos + 1 };
  }
  if (type === 1) {
    if (pos + 2 > buf.length) return null;
    return { val: buf.readInt16BE(pos), next: pos + 2 };
  }
  if (type === 2) {
    if (pos + 4 > buf.length) return null;
    return { val: buf.readInt32BE(pos), next: pos + 4 };
  }
  if (type === 3) {
    if (pos + 8 > buf.length) return null;
    return { val: buf.readBigInt64BE(pos), next: pos + 8 };
  }
  return null;
}

function tarsSkipField(buf: Buffer, pos: number, type: number, depth: number): number | null {
  if (depth > MAX_TARS_DEPTH || pos > buf.length) return null;
  switch (type) {
    case 0:
      return pos + 1 <= buf.length ? pos + 1 : null;
    case 1:
      return pos + 2 <= buf.length ? pos + 2 : null;
    case 2:
    case 4:
      return pos + 4 <= buf.length ? pos + 4 : null;
    case 3:
    case 5:
      return pos + 8 <= buf.length ? pos + 8 : null;
    case 6: {
      if (pos >= buf.length) return null;
      const len = buf[pos];
      return pos + 1 + len <= buf.length ? pos + 1 + len : null;
    }
    case 7: {
      if (pos + 4 > buf.length) return null;
      const len = buf.readUInt32BE(pos);
      return pos + 4 + len <= buf.length ? pos + 4 + len : null;
    }
    case 8: {
      const lh = tarsReadHead(buf, pos);
      if (!lh) return null;
      const lr = tarsReadIntVal(buf, lh.next, lh.type);
      if (!lr) return null;
      const count = Number(lr.val);
      if (!Number.isSafeInteger(count) || count < 0 || count > 4096) return null;
      let cur = lr.next;
      for (let i = 0; i < count * 2; i++) {
        const eh = tarsReadHead(buf, cur);
        if (!eh) return null;
        const nextPos = tarsSkipField(buf, eh.next, eh.type, depth + 1);
        if (nextPos === null) return null;
        cur = nextPos;
      }
      return cur;
    }
    case 9: {
      const lh = tarsReadHead(buf, pos);
      if (!lh) return null;
      const lr = tarsReadIntVal(buf, lh.next, lh.type);
      if (!lr) return null;
      const count = Number(lr.val);
      if (!Number.isSafeInteger(count) || count < 0 || count > 4096) return null;
      let cur = lr.next;
      for (let i = 0; i < count; i++) {
        const eh = tarsReadHead(buf, cur);
        if (!eh) return null;
        const nextPos = tarsSkipField(buf, eh.next, eh.type, depth + 1);
        if (nextPos === null) return null;
        cur = nextPos;
      }
      return cur;
    }
    case 10: {
      let cur = pos;
      let d = 1;
      while (cur < buf.length && d > 0) {
        const ch = tarsReadHead(buf, cur);
        if (!ch) return null;
        if (ch.type === 10) {
          d += 1;
          if (depth + d > MAX_TARS_DEPTH) return null;
          cur = ch.next;
        } else if (ch.type === 11) {
          d -= 1;
          cur = ch.next;
        } else {
          const nextPos = tarsSkipField(buf, ch.next, ch.type, depth + d);
          if (nextPos === null) return null;
          cur = nextPos;
        }
      }
      return d === 0 ? cur : null;
    }
    case 11:
    case 12:
      return pos;
    case 13: {
      const th = tarsReadHead(buf, pos);
      if (!th) return null;
      const lh = tarsReadHead(buf, th.next);
      if (!lh) return null;
      const lr = tarsReadIntVal(buf, lh.next, lh.type);
      if (!lr) return null;
      const len = Number(lr.val);
      if (!Number.isSafeInteger(len) || len < 0 || lr.next + len > buf.length) return null;
      return lr.next + len;
    }
    default:
      return null;
  }
}

function tarsReadStructSlice(
  buf: Buffer,
  pos: number,
  depth: number
): { slice: Buffer; next: number } | null {
  const start = pos;
  let cur = pos;
  let d = 1;
  let endOfBody = pos;
  while (cur < buf.length && d > 0) {
    const beforeHead = cur;
    const ch = tarsReadHead(buf, cur);
    if (!ch) return null;
    if (ch.type === 10) {
      d += 1;
      if (depth + d > MAX_TARS_DEPTH) return null;
      cur = ch.next;
    } else if (ch.type === 11) {
      d -= 1;
      cur = ch.next;
      if (d === 0) {
        endOfBody = beforeHead;
      }
    } else {
      const nextPos = tarsSkipField(buf, ch.next, ch.type, depth + d);
      if (nextPos === null) return null;
      cur = nextPos;
    }
  }
  if (d !== 0) return null;
  return { slice: buf.subarray(start, endOfBody), next: cur };
}

export function tarsReadFieldsExtended(buf: Buffer, depth = 0): Map<number, TarsValue> {
  const map = new Map<number, TarsValue>();
  if (depth > MAX_TARS_DEPTH) return map;
  let pos = 0;

  while (pos < buf.length) {
    const head = tarsReadHead(buf, pos);
    if (!head) break;
    pos = head.next;
    if (head.type === 11) break;

    if (
      head.type === 0 ||
      head.type === 1 ||
      head.type === 2 ||
      head.type === 3 ||
      head.type === 12
    ) {
      const r = tarsReadIntVal(buf, pos, head.type);
      if (!r) break;
      map.set(head.tag, r.val);
      pos = r.next;
    } else if (head.type === 4) {
      if (pos + 4 > buf.length) break;
      map.set(head.tag, buf.readFloatBE(pos));
      pos += 4;
    } else if (head.type === 5) {
      if (pos + 8 > buf.length) break;
      map.set(head.tag, buf.readDoubleBE(pos));
      pos += 8;
    } else if (head.type === 6) {
      if (pos >= buf.length) break;
      const len = buf[pos++];
      if (pos + len > buf.length) break;
      map.set(head.tag, buf.subarray(pos, pos + len).toString('utf-8'));
      pos += len;
    } else if (head.type === 7) {
      if (pos + 4 > buf.length) break;
      const len = buf.readUInt32BE(pos);
      pos += 4;
      if (pos + len > buf.length) break;
      map.set(head.tag, buf.subarray(pos, pos + len).toString('utf-8'));
      pos += len;
    } else if (head.type === 13) {
      const th = tarsReadHead(buf, pos);
      if (!th) break;
      const lh = tarsReadHead(buf, th.next);
      if (!lh) break;
      const lr = tarsReadIntVal(buf, lh.next, lh.type);
      if (!lr) break;
      const len = Number(lr.val);
      if (!Number.isSafeInteger(len) || len < 0 || lr.next + len > buf.length) break;
      map.set(head.tag, buf.subarray(lr.next, lr.next + len));
      pos = lr.next + len;
    } else if (head.type === 10) {
      const st = tarsReadStructSlice(buf, pos, depth);
      if (!st) break;
      map.set(head.tag, st.slice);
      pos = st.next;
    } else if (head.type === 9) {
      const lh = tarsReadHead(buf, pos);
      if (!lh) break;
      const lr = tarsReadIntVal(buf, lh.next, lh.type);
      if (!lr) break;
      const count = Number(lr.val);
      if (!Number.isSafeInteger(count) || count < 0 || count > 2048) break;
      pos = lr.next;
      const items: TarsValue[] = [];
      let ok = true;
      for (let i = 0; i < count && pos < buf.length; i++) {
        const eh = tarsReadHead(buf, pos);
        if (!eh) {
          ok = false;
          break;
        }
        pos = eh.next;
        if (eh.type === 10) {
          const st = tarsReadStructSlice(buf, pos, depth + 1);
          if (!st) {
            ok = false;
            break;
          }
          items.push(st.slice);
          pos = st.next;
        } else if (eh.type === 13) {
          const th = tarsReadHead(buf, pos);
          if (!th) {
            ok = false;
            break;
          }
          const blh = tarsReadHead(buf, th.next);
          if (!blh) {
            ok = false;
            break;
          }
          const blr = tarsReadIntVal(buf, blh.next, blh.type);
          if (!blr) {
            ok = false;
            break;
          }
          const blen = Number(blr.val);
          if (!Number.isSafeInteger(blen) || blen < 0 || blr.next + blen > buf.length) {
            ok = false;
            break;
          }
          items.push(buf.subarray(blr.next, blr.next + blen));
          pos = blr.next + blen;
        } else if (eh.type === 6) {
          if (pos >= buf.length) {
            ok = false;
            break;
          }
          const slen = buf[pos++];
          if (pos + slen > buf.length) {
            ok = false;
            break;
          }
          items.push(buf.subarray(pos, pos + slen).toString('utf-8'));
          pos += slen;
        } else {
          const skipped = tarsSkipField(buf, pos, eh.type, depth + 1);
          if (skipped === null) {
            ok = false;
            break;
          }
          pos = skipped;
        }
      }
      if (!ok || items.length !== count) break;
      map.set(head.tag, items);
    } else {
      const nextPos = tarsSkipField(buf, pos, head.type, depth);
      if (nextPos === null) break;
      pos = nextPos;
    }
  }

  return map;
}

function tarsNum(v: TarsValue | undefined): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'bigint') return Number(v);
  return 0;
}

function tarsIdString(v: TarsValue | undefined): string {
  if (typeof v === 'bigint') return v > 0n ? v.toString() : '';
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? String(Math.trunc(v)) : '';
  return '';
}

export function decodeHuyaMessageBoardPanel(
  payload: Buffer,
  nowMs = Date.now()
): { hasPanel: boolean; items: DecodedSuperChatUpsert[] } {
  const panel = tarsReadFieldsExtended(payload);
  const rawList = panel.get(1);
  if (!Array.isArray(rawList)) return { hasPanel: false, items: [] };

  const out: DecodedSuperChatUpsert[] = [];
  for (const itemBuf of rawList) {
    if (out.length >= MAX_SUPER_CHATS_PER_PACKET) break;
    if (!Buffer.isBuffer(itemBuf)) continue;
    const info = tarsReadFieldsExtended(itemBuf);
    const content = typeof info.get(1) === 'string' ? normalizeSuperChatText(info.get(1) as string) : '';
    if (!content) continue;

    let nick = '';
    const userBuf = info.get(0);
    if (Buffer.isBuffer(userBuf)) {
      const userFields = tarsReadFieldsExtended(userBuf);
      // MessageUser has sNick at tag 1 (and fallback tag 2 if SenderInfo layout appears)
      const sNick = userFields.get(1) ?? userFields.get(2);
      if (typeof sNick === 'string') nick = sNick.trim();
    }

    const totalSecRaw = tarsNum(info.get(4));
    const countDownRaw = tarsNum(info.get(5));
    const remainSec = countDownRaw > 0 ? countDownRaw : totalSecRaw;
    const effectiveRemain = remainSec > 0 ? remainSec : DEFAULT_SUPER_CHAT_DURATION_SEC;
    const effectiveTotal = totalSecRaw > 0 ? totalSecRaw : effectiveRemain;

    const costYuan = tarsNum(info.get(2));
    const costPayFen = tarsNum(info.get(12));
    let price = normalizeSuperChatPrice(costYuan);
    if (price === undefined && costPayFen > 0) {
      price = normalizeSuperChatPrice(costPayFen / 100);
    }

    const msgId = tarsIdString(info.get(9));
    const expiresAt = nowMs + effectiveRemain * 1000;
    const ts = Math.max(0, expiresAt - effectiveTotal * 1000);

    out.push({
      ...(msgId ? { id: `huya:${msgId}` } : {}),
      user: nick,
      text: content,
      price,
      durationSec: effectiveTotal,
      ts,
      expiresAt,
    });
  }

  return { hasPanel: true, items: out };
}

async function decodeHuyaUriPayload(
  uri: number,
  rawPayload: Buffer,
  protoType: number,
  batch: DecodedFrameBatch,
  budget: { remaining: number },
  nowMs: number
): Promise<void> {
  if (uri !== 1400 && uri !== 2001314) return;
  if (rawPayload.length === 0) {
    if (uri === 2001314) batch.huyaBoardRefreshHint = true;
    return;
  }

  let payload = rawPayload;
  if (protoType === 1) {
    if (budget.remaining <= 0) return;
    try {
      payload = await inflateAsync(rawPayload, { maxOutputLength: budget.remaining });
      budget.remaining -= payload.length;
    } catch {
      return;
    }
  }

  if (uri === 1400) {
    if (batch.messages.length >= MAX_NORMAL_MESSAGES_PER_PACKET) return;
    const notice = tarsReadFieldsExtended(payload);
    const rawContent = notice.get(3);
    if (typeof rawContent !== 'string') return;
    const clean = rawContent.replace(/\s+/g, ' ').trim();
    if (!clean) return;

    let nick = '';
    const userBuf = notice.get(0);
    if (Buffer.isBuffer(userBuf)) {
      const uf = tarsReadFieldsExtended(userBuf);
      if (typeof uf.get(2) === 'string') nick = (uf.get(2) as string).trim();
    }
    if (nick === '系统消息') return;

    let color: string | undefined;
    const fmtBuf = notice.get(6);
    if (Buffer.isBuffer(fmtBuf)) {
      const ff = tarsReadFieldsExtended(fmtBuf);
      const fontColor = tarsNum(ff.get(0));
      if (fontColor > 0 && fontColor !== 16777215) {
        color = `#${(fontColor & 0xffffff).toString(16).padStart(6, '0')}`;
      }
    }
    batch.messages.push({ user: nick, text: clean, color });
    if (HUYA_HEADLINE_SC_RE.test(clean)) {
      batch.huyaBoardRefreshHint = true;
    }
    return;
  }

  if (uri === 2001314) {
    const { hasPanel, items } = decodeHuyaMessageBoardPanel(payload, nowMs);
    if (!hasPanel) {
      batch.huyaBoardRefreshHint = true;
      return;
    }
    for (const sc of items) {
      if (batch.superChats.length >= MAX_SUPER_CHATS_PER_PACKET) break;
      batch.superChats.push(sc);
    }
  }
}

export async function decodeHuyaFrameWithSc(
  buf: Buffer,
  nowMs = Date.now()
): Promise<DecodedFrameBatch> {
  const batch = createEmptyBatch();
  const budget = { remaining: MAX_INFLATED_BYTES };
  try {
    const cf = tarsReadFieldsExtended(buf);
    const cmdType = tarsNum(cf.get(0));
    const vData = cf.get(1);
    if (!Buffer.isBuffer(vData)) return batch;

    if (cmdType === 7) {
      // HYPushMessage: tag 0=pushType, tag 1=uri, tag 2=msg, tag 3/4=protocolType
      const pf = tarsReadFieldsExtended(vData);
      const uri = tarsNum(pf.get(1));
      const rawPayload = pf.get(2);
      const protoType = tarsNum(pf.get(4)) || tarsNum(pf.get(3));
      if (Buffer.isBuffer(rawPayload)) {
        await decodeHuyaUriPayload(uri, rawPayload, protoType, batch, budget, nowMs);
      }
    } else if (cmdType === 22) {
      // HYPushMessageV2: tag 0=groupId, tag 1=List<HYMessageItem(tag 0=uri, tag 1=msg, tag 2=msgId)>
      const outer = tarsReadFieldsExtended(vData);
      const list = outer.get(1);
      if (Array.isArray(list)) {
        for (const itemBuf of list) {
          if (!Buffer.isBuffer(itemBuf)) continue;
          const item = tarsReadFieldsExtended(itemBuf);
          const uri = tarsNum(item.get(0));
          const rawPayload = item.get(1);
          if (Buffer.isBuffer(rawPayload)) {
            await decodeHuyaUriPayload(uri, rawPayload, 0, batch, budget, nowMs);
          }
        }
      }
    }
  } catch {
    // Ignore malformed Tars frames
  }
  return batch;
}

// ==================== 4. Huya WUP HTTP Message Board (getHeadLineMessageBoard) ====================

function wupWriteHead(type: number, tag: number): Buffer {
  return tag < 15
    ? Buffer.from([(tag << 4) | (type & 0x0f)])
    : Buffer.from([(15 << 4) | (type & 0x0f), tag]);
}

function wupWriteInt(tag: number, val: number | bigint): Buffer {
  const big = typeof val === 'bigint' ? val : BigInt(Math.trunc(val));
  if (big === 0n) return wupWriteHead(12, tag);
  if (big >= -128n && big <= 127n) {
    const b = Buffer.alloc(1);
    b.writeInt8(Number(big));
    return Buffer.concat([wupWriteHead(0, tag), b]);
  }
  if (big >= -32768n && big <= 32767n) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(Number(big));
    return Buffer.concat([wupWriteHead(1, tag), b]);
  }
  if (big >= -2147483648n && big <= 2147483647n) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Number(big));
    return Buffer.concat([wupWriteHead(2, tag), b]);
  }
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(big);
  return Buffer.concat([wupWriteHead(3, tag), b]);
}

function wupWriteString(tag: number, str: string): Buffer {
  const sb = Buffer.from(str, 'utf-8');
  if (sb.length < 256) {
    return Buffer.concat([wupWriteHead(6, tag), Buffer.from([sb.length]), sb]);
  }
  const lb = Buffer.alloc(4);
  lb.writeUInt32BE(sb.length);
  return Buffer.concat([wupWriteHead(7, tag), lb, sb]);
}

function wupWriteBytes(tag: number, buf: Buffer): Buffer {
  return Buffer.concat([wupWriteHead(13, tag), Buffer.from([0]), wupWriteInt(0, buf.length), buf]);
}

function wupWriteStruct(tag: number, body: Buffer): Buffer {
  return Buffer.concat([wupWriteHead(10, tag), body, wupWriteHead(11, 0)]);
}

function wupWriteMapStringBytes(tag: number, entries: Array<[string, Buffer]>): Buffer {
  const parts: Buffer[] = [wupWriteHead(8, tag), wupWriteInt(0, entries.length)];
  for (const [k, v] of entries) {
    parts.push(wupWriteString(0, k));
    parts.push(wupWriteBytes(1, v));
  }
  return Buffer.concat(parts);
}

export function encodeHuyaMessageBoardWupRequest(presenterUid: string | number): Buffer {
  const pid = BigInt(String(presenterUid).trim());
  const userId = wupWriteString(4, 'webh5&2501010000&websocket');
  const reqBody = Buffer.concat([
    wupWriteInt(0, pid),
    wupWriteString(1, ''),
    wupWriteStruct(2, userId),
    wupWriteInt(3, 0),
    wupWriteInt(4, 50),
  ]);
  const sBuf = wupWriteMapStringBytes(0, [['tReq', wupWriteStruct(0, reqBody)]]);
  const pkt = Buffer.concat([
    wupWriteInt(1, 3), // iVersion = 3 (WUP v3)
    wupWriteInt(2, 0), // cPacketType
    wupWriteInt(3, 0), // iMessageType
    wupWriteInt(4, 0), // iRequestId
    wupWriteString(5, 'wupui'),
    wupWriteString(6, 'getHeadLineMessageBoard'),
    wupWriteBytes(7, sBuf),
    wupWriteInt(8, 0), // iTimeout
    wupWriteMapStringBytes(9, []),
    wupWriteMapStringBytes(10, []),
  ]);
  const frame = Buffer.allocUnsafe(4 + pkt.length);
  frame.writeUInt32BE(frame.length, 0);
  pkt.copy(frame, 4);
  return frame;
}

function extractWupMapEntry(sBuf: Buffer, targetKey: string): Buffer | null {
  let pos = 0;
  const h0 = tarsReadHead(sBuf, pos);
  if (!h0 || h0.type !== 8) return null;
  pos = h0.next;
  const ch = tarsReadHead(sBuf, pos);
  if (!ch) return null;
  const cr = tarsReadIntVal(sBuf, ch.next, ch.type);
  if (!cr) return null;
  const count = Number(cr.val);
  if (!Number.isSafeInteger(count) || count < 0 || count > 256) return null;
  pos = cr.next;

  for (let i = 0; i < count && pos < sBuf.length; i++) {
    const kh = tarsReadHead(sBuf, pos);
    if (!kh || (kh.type !== 6 && kh.type !== 7)) return null;
    pos = kh.next;
    let klen = 0;
    if (kh.type === 6) {
      if (pos >= sBuf.length) return null;
      klen = sBuf[pos++];
    } else {
      if (pos + 4 > sBuf.length) return null;
      klen = sBuf.readUInt32BE(pos);
      pos += 4;
    }
    if (pos + klen > sBuf.length) return null;
    const key = sBuf.subarray(pos, pos + klen).toString('utf-8');
    pos += klen;

    const vh = tarsReadHead(sBuf, pos);
    if (!vh || vh.type !== 13) return null;
    const eth = tarsReadHead(sBuf, vh.next);
    if (!eth) return null;
    const vlh = tarsReadHead(sBuf, eth.next);
    if (!vlh) return null;
    const vlr = tarsReadIntVal(sBuf, vlh.next, vlh.type);
    if (!vlr) return null;
    const vlen = Number(vlr.val);
    if (!Number.isSafeInteger(vlen) || vlen < 0 || vlr.next + vlen > sBuf.length) return null;
    const val = sBuf.subarray(vlr.next, vlr.next + vlen);
    pos = vlr.next + vlen;

    if (key === targetKey) return val;
  }
  return null;
}

export function decodeHuyaMessageBoardWupResponse(
  buf: Buffer,
  nowMs = Date.now()
): DecodedSuperChatUpsert[] {
  if (!Buffer.isBuffer(buf) || buf.length <= 4) return [];
  try {
    const declaredLen = buf.readUInt32BE(0);
    const body = declaredLen >= 4 && declaredLen <= buf.length ? buf.subarray(4, declaredLen) : buf.subarray(4);
    const pkt = tarsReadFieldsExtended(body);
    const sBuf = pkt.get(7);
    if (!Buffer.isBuffer(sBuf)) return [];
    const tRsp = extractWupMapEntry(sBuf, 'tRsp');
    if (!tRsp) return [];
    const wrapped = tarsReadFieldsExtended(tRsp);
    const rspStruct = wrapped.get(0);
    if (!Buffer.isBuffer(rspStruct)) return [];
    const rspFields = tarsReadFieldsExtended(rspStruct);
    const panelBuf = rspFields.get(1);
    if (!Buffer.isBuffer(panelBuf)) return [];
    return decodeHuyaMessageBoardPanel(panelBuf, nowMs).items;
  } catch {
    return [];
  }
}
