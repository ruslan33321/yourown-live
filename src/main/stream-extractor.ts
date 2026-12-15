import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { Session } from 'electron';
import type {
  DirectStreamRequest,
  DirectStreamResult,
  DirectStreamCodec,
  LiveRoomStatus,
  LiveStatusCheckItem,
  PlatformId,
  StreamOptionItem,
} from '../shared/types';
import {
  isValidXiaohongshuRoomId,
  sanitizeXiaohongshuHostId,
  sanitizeXiaohongshuLiveRoomUrl,
} from '../shared/platforms';
import { recordDiagnostic } from './diagnostics';
import { probeVerifiedPublicUrl } from './cast-stream-proxy';
import { disposeDouyuSigner, signDouyuQuery } from './douyu-signer';
import { normalizeLiveTarget, restrictedFetch, type RestrictedFetcher, type RestrictedReadOptions } from './restricted-http';

export interface StreamTransportOptions {
  transportPolicy?: 'default' | 'restricted';
  restrictedFetcher?: RestrictedFetcher;
  signal?: AbortSignal;
}

const extractorTransport = new AsyncLocalStorage<{
  fetcher: RestrictedFetcher;
  cacheScope: string;
  signal?: AbortSignal;
} | undefined>();
const fetcherIds = new WeakMap<RestrictedFetcher, number>();
let nextFetcherId = 0;

function withTransport<T>(options: StreamTransportOptions, run: () => T): T {
  if (options.transportPolicy !== 'restricted') return extractorTransport.run(undefined, run);
  const fetcher = options.restrictedFetcher ?? restrictedFetch;
  let id = fetcherIds.get(fetcher);
  if (id === undefined) {
    id = ++nextFetcherId;
    fetcherIds.set(fetcher, id);
  }
  return extractorTransport.run({ fetcher, cacheScope: `restricted:${id}`, signal: options.signal }, run);
}

function transportKey(target: string | number = ''): string {
  return `${extractorTransport.getStore()?.cacheScope ?? 'default'}:${target}`;
}

function fetchFromPlatform(url: string, init?: RequestInit, options?: RestrictedReadOptions): Promise<Response> {
  const transport = extractorTransport.getStore();
  if (!transport) return fetch(url, init);
  const signal = transport.signal && init?.signal
    ? AbortSignal.any([transport.signal, init.signal])
    : transport.signal ?? init?.signal;
  signal?.throwIfAborted();
  return transport.fetcher(url, { ...init, signal }, options);
}
import {
  DOUYIN_WEB_BROWSER_VERSION,
  DOUYIN_WEB_UA,
  signDouyinAbogus,
} from './douyin-abogus';
import { getNativeCore } from './native-core';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const HUYA_CDN_LABELS: Record<string, string> = {
  AL: '阿里主线',
  TX: '腾讯主线',
  HW: '华为线路',
  HS: '火山主线',
  WS: '网宿线路',
  AL13: '阿里备线',
  TX15: '腾讯备线',
  HS24: '火山备线',
  HY: '虎牙自建',
};

const DOUYIN_QUALITY_LABELS: Record<string, string> = {
  origin_60: '原画 60帧',
  origin: '原画',
  ORIGIN: '原画',
  '4k_60': '4K 60帧',
  '4k': '4K 超清',
  '2k_60': '2K 60帧',
  '2k': '2K 超清',
  hdr: '真彩 HDR',
  uhd_60: '蓝光 60帧',
  uhd: '蓝光超清',
  FULL_HD1: '蓝光',
  full_hd1: '蓝光',
  hd_60: '超清 60帧',
  hd: '超清',
  HD1: '超清',
  sd: '高清',
  SD1: '高清',
  sd1: '高清',
  ld: '标清',
  SD2: '标清',
  sd2: '标清',
  md: '流畅',
  ao: '仅音频',
};

const DOUYIN_QUALITY_ORDER = [
  '4k_60',
  '4k',
  '2k_60',
  '2k',
  'hdr',
  'origin_60',
  'origin',
  'ORIGIN',
  'uhd_60',
  'FULL_HD1',
  'full_hd1',
  'uhd',
  'hd_60',
  'HD1',
  'hd',
  'SD1',
  'sd1',
  'sd',
  'SD2',
  'sd2',
  'ld',
  'md',
];

const douyinTtwidCache = new Map<string, { value: string; expiresAt: number }>();
const huyaRidCache = new Map<string, string>();
const douyuRidCache = new Map<string, string>();

interface DouyuBetardRoom {
  room_id?: number;
  room_name?: string;
  nickname?: string;
  show_status?: number;
  videoLoop?: number;
  second_lvl_name?: string;
  cate_name?: string;
}

export async function withRequestDeadline<T>(
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
  parentSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([request(signal), cancelled]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    controller.abort();
  }
}

async function fetchDouyuBetard(
  rid: string,
  extraHeaders: Record<string, string> = {},
  liveSession?: Session,
  parentSignal?: AbortSignal
): Promise<DouyuBetardRoom | null> {
  try {
    const url = `https://www.douyu.com/betard/${encodeURIComponent(rid)}`;
    const text = await withRequestDeadline(5500, async signal => {
      const resp = liveSession
        ? await sessionFetchForPlatform(liveSession, url, { signal })
        : await fetchFromPlatform(url, {
            headers: { 'User-Agent': DESKTOP_UA, Referer: `https://www.douyu.com/${rid}`, ...extraHeaders },
            signal,
          });
      return await resp.text();
    }, parentSignal);
    if (!text.trim().startsWith('{')) return null;
    const json = JSON.parse(text) as { room?: DouyuBetardRoom; game?: { tag_name?: string } };
    if (!json?.room?.room_id) return null;
    if (!json.room.second_lvl_name && json.game?.tag_name) {
      json.room.second_lvl_name = json.game.tag_name;
    }
    return json.room;
  } catch {
    parentSignal?.throwIfAborted();
    return null;
  }
}

export function resolveDouyuRealRid(rawRoomId: string, options: StreamTransportOptions = {}) {
  return withTransport(options, () => resolveDouyuRealRidInternal(rawRoomId, options.signal));
}

async function resolveDouyuRealRidInternal(rawRoomId: string, signal?: AbortSignal): Promise<{
  rid: string;
  room?: DouyuBetardRoom | null;
}> {
  const clean = rawRoomId.trim();
  if (extractorTransport.getStore() && !normalizeLiveTarget('douyu', clean)) return { rid: clean };
  const cacheKey = transportKey(clean.toLowerCase());
  const cached = douyuRidCache.get(cacheKey);
  if (cached) {
    const room = await fetchDouyuBetard(cached, {}, undefined, signal);
    return { rid: cached, room };
  }

  // 1. Try betard directly (works for standard numeric room IDs like 9999, 288016)
  const directRoom = await fetchDouyuBetard(clean, {}, undefined, signal);
  if (directRoom?.room_id) {
    const realRid = String(directRoom.room_id);
    douyuRidCache.set(cacheKey, realRid);
    return { rid: realRid, room: directRoom };
  }

  // 2. Fallback to m.douyu.com/{id} — resolves vanity short IDs (e.g. 728 -> 12821, 2222 -> 4615502) & slugs
  try {
    const html = await withRequestDeadline(6500, async requestSignal => {
      const resp = await fetchFromPlatform(`https://m.douyu.com/${encodeURIComponent(clean)}`, {
        headers: { 'User-Agent': MOBILE_UA, Referer: 'https://m.douyu.com/' },
        signal: requestSignal,
      });
      return await resp.text();
    }, signal);
    const match =
      html.match(/"rid"\s*:\s*(\d+)/) ||
      html.match(/room_id["']?\s*[:=]\s*["']?(\d+)/);
    if (match?.[1]) {
      const realRid = match[1];
      const room = await fetchDouyuBetard(realRid, {}, undefined, signal);
      douyuRidCache.set(cacheKey, realRid);
      return { rid: realRid, room };
    }
  } catch {
    signal?.throwIfAborted();
    // Ignore mobile page lookup errors
  }

  return { rid: clean, room: null };
}

function md5(input: string): string {
  return crypto.createHash('md5').update(String(input)).digest('hex');
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 7000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFromPlatform(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFreshAnonymousDouyinTtwid(): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetchFromPlatform('https://live.douyin.com/', {
      method: 'HEAD',
      headers: { 'User-Agent': DOUYIN_WEB_UA },
      signal: controller.signal,
    });
    let setCookies = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
    let ttwid =
      setCookies
        .map((c) => c.split(';')[0])
        .find((pair) => pair.startsWith('ttwid=')) || '';
    if (!ttwid) {
      const getResp = await fetchFromPlatform('https://live.douyin.com/', {
        headers: { 'User-Agent': DOUYIN_WEB_UA },
        signal: controller.signal,
      });
      setCookies = getResp.headers.getSetCookie ? getResp.headers.getSetCookie() : [];
      ttwid =
        setCookies
          .map((c) => c.split(';')[0])
          .find((pair) => pair.startsWith('ttwid=')) || '';
      void getResp.body?.cancel().catch(() => {});
    }
    if (ttwid) {
      douyinTtwidCache.set(transportKey(), { value: ttwid, expiresAt: Date.now() + 30 * 60 * 1000 });
    }
    return ttwid;
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function getDouyinCookieHeader(forceRefresh = false): Promise<string> {
  // IMPORTANT: Never send logged-in Douyin sessionid / bd_ticket_guard_* cookies to web/enter,
  // otherwise Douyin's ticket-guard WAF rejects requests without signed client-data headers and returns empty body!
  // An anonymous ttwid + __ac_nonce unlocks full 1080p60 origin FLV/HLS streams cleanly.
  const now = Date.now();
  const cachedDouyinTtwid = douyinTtwidCache.get(transportKey());
  let ttwid =
    !forceRefresh && cachedDouyinTtwid && now < cachedDouyinTtwid.expiresAt
      ? cachedDouyinTtwid.value
      : '';
  if (!ttwid) {
    ttwid = await fetchFreshAnonymousDouyinTtwid();
  }
  return ttwid
    ? `${ttwid}; __ac_nonce=0123407cc00a9e438deb4`
    : '__ac_nonce=0123407cc00a9e438deb4';
}

function buildHuyaAntiCode(
  streamName: string,
  rawAntiCode: string,
  ratioBitrate?: string,
  codec: '264' | '265' = '264'
): string {
  const native = getNativeCore();
  if (native) {
    return native.buildHuyaAnticode(
      streamName,
      rawAntiCode,
      Date.now(),
      Math.floor(Math.random() * 99999999),
      ratioBitrate ?? null,
      codec
    );
  }
  const params = new URLSearchParams(rawAntiCode.replace(/&amp;/g, '&'));
  const fmRaw = params.get('fm');
  const wsTime = Math.floor(Date.now() / 1000 + 21600).toString(16);
  const uid = String(1460000000000 + Math.floor(Math.random() * 99999999));
  const seqid = String(Number(uid) + Date.now());
  const ctype = params.get('ctype') || 'huya_live';
  const t = params.get('t') || '100';
  const fs = params.get('fs') || 'bgct';

  let wsSecret = params.get('wsSecret') || '';
  if (fmRaw) {
    let fmDecoded = fmRaw;
    try {
      fmDecoded = decodeURIComponent(fmRaw);
    } catch {
      fmDecoded = fmRaw;
    }
    const fm = Buffer.from(fmDecoded, 'base64').toString('utf-8');
    const prefix = fm.split('_')[0];
    const ss = md5(`${seqid}|${ctype}|${t}`);
    wsSecret = md5(`${prefix}_${uid}_${streamName}_${ss}_${wsTime}`);
  }

  const out = new URLSearchParams({
    wsSecret,
    wsTime,
    seqid,
    ctype,
    ver: '1',
    fs,
    u: uid,
    t,
    sv: '2401090219',
    sdk_sid: String(Date.now()),
    codec,
  });
  if (ratioBitrate && ratioBitrate !== '0') {
    out.set('ratio', ratioBitrate);
  }
  return out.toString();
}

async function resolveHuyaNumericRid(roomId: string): Promise<string> {
  if (/^\d+$/.test(roomId)) return roomId;
  const cacheKey = transportKey(roomId.trim().toLowerCase());
  const cached = huyaRidCache.get(cacheKey);
  if (cached) return cached;

  const resp = await fetchWithTimeout(`https://m.huya.com/${encodeURIComponent(roomId)}`, {
    headers: { 'User-Agent': MOBILE_UA, Referer: 'https://m.huya.com/' },
  });
  const html = await resp.text();
  const match =
    html.match(/"lProfileRoom"\s*:\s*(\d+)/) ||
    html.match(/"lp"\s*:\s*(\d+)/) ||
    html.match(/lProfileRoom["']?\s*[:=]\s*["']?(\d+)/);
  if (match?.[1]) {
    huyaRidCache.set(cacheKey, match[1]);
    return match[1];
  }
  return roomId;
}

interface HuyaStreamInfo {
  sCdnType: string;
  sStreamName: string;
  sFlvUrl: string;
  sFlvUrlSuffix: string;
  sFlvAntiCode: string;
  sHlsUrl?: string;
  sHlsUrlSuffix?: string;
  sHlsAntiCode?: string;
}

interface HuyaBitRate {
  iBitRate: number;
  sDisplayName: string;
  iCodecType?: number;
  iCompatibleFlag?: number;
  iHEVCBitRate?: number;
}

async function fetchHuyaDesktopStream(
  roomId: string,
  liveSession: Session,
  hevcSupported: boolean
): Promise<{
  cdnList: HuyaStreamInfo[];
  rateArray: HuyaBitRate[];
} | null> {
  try {
    const resp = await sessionFetchWithTimeout(
      liveSession,
      `https://www.huya.com/${encodeURIComponent(roomId)}`,
      5500,
      { headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.huya.com/' } }
    );
    if (!resp.ok) return null;
    const html = await resp.text();
    const marker = /\bhyPlayerConfig\s*=\s*\{[\s\S]*?\bstream\s*:\s*(?=\{)/.exec(html);
    if (!marker) return null;

    // Read only the JSON stream object; never execute scripts from the room page.
    const start = marker.index + marker[0].length;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < html.length; i += 1) {
      const ch = html[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) {
        const stream = JSON.parse(html.slice(start, i + 1)) as {
          data?: Array<{ gameStreamInfoList?: HuyaStreamInfo[] }>;
          vMultiStreamInfo?: HuyaBitRate[];
        };
        const cdnList = (stream.data?.[0]?.gameStreamInfoList || []).filter(
          (c) =>
            Boolean(c.sFlvUrl && c.sFlvUrlSuffix && c.sFlvAntiCode) ||
            Boolean(c.sHlsUrl && c.sHlsUrlSuffix && c.sHlsAntiCode)
        );
        const allRates = stream.vMultiStreamInfo || [];
        const hasAvcFallback = allRates.some(
          (r) => (r.iCodecType ?? 0) === 0 && Number.isFinite(r.iBitRate) && r.iBitRate >= 0
        );
        // Keep H.264 qualities plus (on HEVC-capable clients) explicit SDR HEVC-only tiers such as tournament 2K
        // (`iCodecType === 1 && iCompatibleFlag === 0 && iHEVCBitRate > 0`), while excluding PQ HDR (`iCompatibleFlag !== 0`).
        const rateArray = allRates.filter((r) => {
          if (!Number.isFinite(r.iBitRate) || r.iBitRate < 0) return false;
          if ((r.iCodecType ?? 0) === 0) return true;
          return (
            hevcSupported &&
            r.iCodecType === 1 &&
            r.iCompatibleFlag === 0 &&
            r.iBitRate > 0 &&
            typeof r.iHEVCBitRate === 'number' &&
            Number.isFinite(r.iHEVCBitRate) &&
            r.iHEVCBitRate > 0
          );
        });
        return cdnList.length && hasAvcFallback && rateArray.length ? { cdnList, rateArray } : null;
      }
    }
  } catch {
    // Keep the mobile API as a fallback if the desktop page is unavailable or changes format.
  }
  return null;
}

async function extractHuya(
  req: DirectStreamRequest,
  liveSession: Session
): Promise<DirectStreamResult> {
  const referer = 'https://www.huya.com/';
  const numericRid = await resolveHuyaNumericRid(req.roomId);

  const resp = await fetchWithTimeout(
    `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(numericRid)}`,
    {
      headers: {
        'User-Agent': MOBILE_UA,
        Referer: 'https://m.huya.com/',
      },
    }
  );
  const json = (await resp.json()) as {
    status?: number;
    message?: string;
    data?: {
      liveStatus?: string;
      profileInfo?: { nick?: string };
      liveData?: { introduction?: string; nick?: string; gameFullName?: string };
      stream?: {
        baseSteamInfoList?: HuyaStreamInfo[];
        flv?: {
          rateArray?: HuyaBitRate[];
        };
      };
    };
  };

  const data = json?.data;
  const title = data?.liveData?.introduction || data?.profileInfo?.nick;
  const anchorName = data?.profileInfo?.nick || data?.liveData?.nick;
  const category = data?.liveData?.gameFullName?.trim() || undefined;

  if (!data || data.liveStatus !== 'ON') {
    return {
      ok: false,
      platform: 'huya',
      roomId: req.roomId,
      status: 'offline',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: '主播暂未开播',
    };
  }

  const hevcSupported = Boolean(req.supportedCodecs?.hevcFlv ?? req.supportsHevc);

  // Mobile rateArray can omit the origin label (e.g. 蓝光30M, bitrate 0) and PC-only / 2K tiers.
  // Use the same Chromium session as platform login to read the desktop player's stream config.
  const desktopStream = await fetchHuyaDesktopStream(req.roomId, liveSession, hevcSupported);
  const supportsFlv = req.supportedContainers?.flv !== false;
  const supportsHls = req.supportedContainers?.hls !== false;
  const hasFlv = (cdn: HuyaStreamInfo) => Boolean(supportsFlv && cdn.sFlvUrl && cdn.sFlvUrlSuffix && cdn.sFlvAntiCode);
  const hasHls = (cdn: HuyaStreamInfo) => Boolean(supportsHls && cdn.sHlsUrl && cdn.sHlsUrlSuffix && cdn.sHlsAntiCode);
  const desktopCdns = desktopStream?.cdnList.filter(cdn => hasFlv(cdn) || hasHls(cdn));
  const cdnList = desktopCdns?.length ? desktopCdns
    : (data.stream?.baseSteamInfoList || []).filter(cdn => hasFlv(cdn) || hasHls(cdn));
  if (cdnList.length === 0) {
    return {
      ok: false,
      platform: 'huya',
      roomId: req.roomId,
      status: 'error',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: '未获取到虎牙直播流地址',
    };
  }

  const rateArray = desktopStream?.rateArray || data.stream?.flv?.rateArray || [];
  type HuyaTierMeta = {
    id: string;
    label: string;
    hasAvc: boolean;
    hevcBitrate?: number;
  };
  const tierMap = new Map<string, HuyaTierMeta>();
  const rawQualities: HuyaTierMeta[] = [];
  for (const r of rateArray) {
    const id = String(r.iBitRate);
    const isAvc = (r.iCodecType ?? 0) === 0;
    const validHevcBr =
      typeof r.iHEVCBitRate === 'number' &&
      Number.isFinite(r.iHEVCBitRate) &&
      (id === '0' ? r.iHEVCBitRate >= 0 : r.iHEVCBitRate > 0)
        ? r.iHEVCBitRate
        : undefined;
    const existing = tierMap.get(id);
    if (existing) {
      if (isAvc) existing.hasAvc = true;
      if (existing.hevcBitrate === undefined && validHevcBr !== undefined) {
        existing.hevcBitrate = validHevcBr;
      }
      if (!existing.label && r.sDisplayName) {
        existing.label = r.sDisplayName;
      }
    } else {
      const meta: HuyaTierMeta = {
        id,
        label: r.sDisplayName || (id === '0' ? '原画' : `${r.iBitRate}K`),
        hasAvc: isAvc,
        hevcBitrate: validHevcBr,
      };
      tierMap.set(id, meta);
      rawQualities.push(meta);
    }
  }
  // Preserve desktop published order when `0` is already listed (e.g. tournament `2K (14000)` above `蓝光10M (0)`);
  // synthesize `0` at the top only when absent (such as mobile `rateArray`).
  if (!tierMap.has('0')) {
    const synthZero: HuyaTierMeta = { id: '0', label: '原画', hasAvc: true };
    tierMap.set('0', synthZero);
    rawQualities.unshift(synthZero);
  }

  const selectedQualityId =
    req.qualityId && rawQualities.some((q) => q.id === req.qualityId)
      ? req.qualityId
      : req.autoHighestQuality !== false
        ? rawQualities[0].id
        : (rawQualities[1]?.id ?? rawQualities[0].id);

  const selectedCdn =
    (req.lineId && cdnList.find((c) => c.sCdnType === req.lineId)) || cdnList[0];

  // Compute high-bitrate origin stripping strictly from AVC tiers so HEVC-only tiers never alter H.264 stream names.
  const hasHighBitrateTier = rawQualities.some((q) => q.hasAvc && Number(q.id) >= 4000);
  const selectedTier = tierMap.get(selectedQualityId);
  // HEVC-only tiers (like tournament 2K `14000`) fall back to AVC origin (`0`), never polluting H.264 URLs with `ratio=14000`.
  const avcFallbackQualityId = selectedTier?.hasAvc ? selectedQualityId : '0';
  const effectiveAvcStreamName =
    avcFallbackQualityId === '0' && hasHighBitrateTier
      ? selectedCdn.sStreamName.replace(/-imgplus$/, '')
      : selectedCdn.sStreamName;

  let h264FlvUrl: string | undefined;
  if (supportsFlv && selectedCdn.sFlvUrl && selectedCdn.sFlvUrlSuffix && selectedCdn.sFlvAntiCode) {
    const flvAnti = buildHuyaAntiCode(
      effectiveAvcStreamName,
      selectedCdn.sFlvAntiCode,
      avcFallbackQualityId,
      '264'
    );
    h264FlvUrl = `${selectedCdn.sFlvUrl.replace(/^http:/, 'https:')}/${effectiveAvcStreamName}.${selectedCdn.sFlvUrlSuffix}?${flvAnti}`;
  }

  const hevcBitrate = selectedTier?.hevcBitrate;
  const useHevc = Boolean(
    supportsFlv && hevcSupported &&
      desktopStream &&
      selectedCdn.sFlvUrl &&
      selectedCdn.sFlvUrlSuffix &&
      selectedCdn.sFlvAntiCode &&
      typeof hevcBitrate === 'number' &&
      Number.isFinite(hevcBitrate) &&
      hevcBitrate >= 0
  );
  const flvUrl = useHevc
    ? `${selectedCdn.sFlvUrl.replace(/^http:/, 'https:')}/${selectedCdn.sStreamName}.${selectedCdn.sFlvUrlSuffix}?${buildHuyaAntiCode(selectedCdn.sStreamName, selectedCdn.sFlvAntiCode, String(hevcBitrate), '265')}`
    : h264FlvUrl;

  let hlsUrl: string | undefined;
  if (supportsHls && selectedCdn.sHlsUrl && selectedCdn.sHlsUrlSuffix && selectedCdn.sHlsAntiCode) {
    const hlsAnti = buildHuyaAntiCode(
      effectiveAvcStreamName,
      selectedCdn.sHlsAntiCode,
      avcFallbackQualityId,
      '264'
    );
    hlsUrl = `${selectedCdn.sHlsUrl.replace(/^http:/, 'https:')}/${effectiveAvcStreamName}.${selectedCdn.sHlsUrlSuffix}?${hlsAnti}`;
  }

  if (!flvUrl && !hlsUrl) {
    return {
      ok: false,
      platform: 'huya',
      roomId: req.roomId,
      status: 'error',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: '未获取到虎牙可用协议流地址',
    };
  }

  const qualities: StreamOptionItem[] = rawQualities.map((q) => ({
    id: q.id,
    label: q.label,
    active: q.id === selectedQualityId,
  }));

  const seenCdns = new Set<string>();
  const lines: StreamOptionItem[] = [];
  for (const c of cdnList) {
    if (seenCdns.has(c.sCdnType)) continue;
    seenCdns.add(c.sCdnType);
    lines.push({
      id: c.sCdnType,
      label: HUYA_CDN_LABELS[c.sCdnType] || c.sCdnType,
      active: c.sCdnType === selectedCdn.sCdnType,
    });
  }

  return {
    ok: true,
    platform: 'huya',
    roomId: req.roomId,
    status: 'live',
    title,
    anchorName,
    category,
    flvUrl,
    flvCodec: flvUrl ? (useHevc ? 'hevc' : 'avc') : undefined,
    ...(useHevc && h264FlvUrl ? { flvFallbackUrl: h264FlvUrl } : {}),
    ...(useHevc && h264FlvUrl && avcFallbackQualityId !== selectedQualityId
      ? { flvFallbackQualityId: avcFallbackQualityId }
      : {}),
    hlsUrl,
    hlsCodec: hlsUrl ? 'avc' : undefined,
    referer,
    qualities,
    lines,
  };
}

function scoreBilibiliHost(host: string): number {
  const h = host.toLowerCase();
  if (h.includes('mcdn') || h.includes('pcdn')) return 4;
  if (h.includes('gotcha101') || h.includes('ov-gotcha')) return 3;
  // Commercial gotcha CDNs (Tencent/Aliyun/etc. like gotcha04b/gotcha208/gotcha209) have much lower TTFB than cn-*-fx-*
  if (h.includes('gotcha')) return 0;
  return 1;
}

function labelBilibiliUrl(url: string, idx: number): string {
  const lower = url.toLowerCase();
  if (lower.includes('mcdn') || lower.includes('pcdn')) return `备线 ${idx + 1}`;
  if (lower.includes('gotcha101') || lower.includes('ov-gotcha')) return `备用 ${idx + 1}`;
  if (lower.includes('gotcha')) return `高速主线 ${idx + 1}`;
  return `主线 ${idx + 1}`;
}

let cachedFastBiliHost: { host: string; expiresAt: number } | null = null;

async function raceFastestBilibiliUrl(
  urls: string[],
  headers: Record<string, string>,
  probeSafety?: { enforcePublic?: boolean; allowLoopbackForTest?: boolean }
): Promise<{ index: number; finalUrl: string; ms: number } | null> {
  // CDN 地址由平台动态下发，交由媒体代理校验，受限提取阶段不主动测速。
  if (urls.length <= 1 || extractorTransport.getStore()) return null;

  // Reuse recently-verified fast CDN host (5 min TTL) to avoid redundant 4-way GET首包 bandwidth
  const now = Date.now();
  if (cachedFastBiliHost && now < cachedFastBiliHost.expiresAt && !probeSafety?.enforcePublic) {
    const cachedIdx = urls.findIndex((u) => {
      try {
        return new URL(u).hostname.toLowerCase() === cachedFastBiliHost!.host;
      } catch {
        return false;
      }
    });
    if (cachedIdx >= 0) {
      return { index: cachedIdx, finalUrl: urls[cachedIdx], ms: 0 };
    }
  }

  const maxProbe = Math.min(urls.length, 3);
  const controllers: AbortController[] = [];
  const startedAt = Date.now();
  const hardTimeout = setTimeout(() => {
    for (const c of controllers) {
      try {
        c.abort();
      } catch {
        // Ignore
      }
    }
  }, 1500);

  const probes = urls.slice(0, maxProbe).map((url, idx) => {
    const ac = new AbortController();
    controllers.push(ac);
    if (probeSafety?.enforcePublic) {
      return probeVerifiedPublicUrl(url, {
        referer: headers.Referer || headers.referer || '',
        userAgent: headers['User-Agent'] || headers['user-agent'],
        readFirstBytes: 0,
        timeoutMs: 1500,
        signal: ac.signal,
        allowLoopbackForTest: probeSafety.allowLoopbackForTest,
      }).then((resp) => {
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        return { index: idx, finalUrl: resp.finalUrl || url, ms: Date.now() - startedAt };
      });
    }
    return fetch(url, { headers, redirect: 'follow', signal: ac.signal }).then((resp) => {
      void resp.body?.cancel().catch(() => {});
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      return { index: idx, finalUrl: resp.url || url, ms: Date.now() - startedAt };
    });
  });

  try {
    const winner = await Promise.any(probes);
    if (winner.ms <= 800) {
      try {
        const winHost = new URL(urls[winner.index]).hostname.toLowerCase();
        if (winHost) {
          cachedFastBiliHost = { host: winHost, expiresAt: Date.now() + 5 * 60 * 1000 };
        }
      } catch {
        // Ignore malformed host
      }
    }
    return winner;
  } catch {
    return null;
  } finally {
    clearTimeout(hardTimeout);
    for (const c of controllers) {
      try {
        c.abort();
      } catch {
        // Ignore
      }
    }
  }
}

const bilibiliAnchorCache = new Map<string, string>();
const bilibiliRealRidCache = new Map<string, { realRid: string; uid?: number }>();
const BILI_WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
  28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
  54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
const biliWbiCache = new Map<string, { imgKey: string; subKey: string; expiresAt: number }>();
const biliWarmAt = new Map<string, number>();

async function sessionFetchWithTimeout(
  liveSession: Session,
  url: string,
  timeoutMs = 5500,
  init: RequestInit = {}
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await sessionFetchForPlatform(liveSession, url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sessionFetchForPlatform(liveSession: Session, url: string, init: RequestInit): Promise<Response> {
  if (!extractorTransport.getStore()) return liveSession.fetch(url, { ...init, credentials: 'include' });
  const headers = new Headers(init.headers);
  headers.delete('cookie');
  const cookies = await liveSession.cookies.get({ url });
  const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  if (cookie) headers.set('cookie', cookie);
  return fetchFromPlatform(url, { ...init, headers });
}

function resolveBilibiliCategory(info?: {
  area_name?: string;
  parent_area_name?: string;
  tags?: string;
}): string | undefined {
  if (!info) return undefined;
  const area = (info.area_name || '').trim();
  const parent = (info.parent_area_name || '').trim();
  const tags = (info.tags || '').trim();
  if (tags && (!area || /赛事|综合|其他/.test(area))) {
    const firstGameTag = tags
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .find((t) => /^(英雄联盟|lol|王者荣耀|dota2?|cs2|csgo|无畏契约|绝地求生|apex|原神|三角洲)$/i.test(t));
    if (firstGameTag) return firstGameTag;
  }
  return area || parent || undefined;
}

async function getBilibiliWbiKeys(
  liveSession: Session
): Promise<{ imgKey: string; subKey: string } | null> {
  const now = Date.now();
  const cachedBiliWbiKeys = biliWbiCache.get(transportKey());
  if (cachedBiliWbiKeys && now < cachedBiliWbiKeys.expiresAt) {
    return { imgKey: cachedBiliWbiKeys.imgKey, subKey: cachedBiliWbiKeys.subKey };
  }
  try {
    const resp = await sessionFetchWithTimeout(
      liveSession,
      'https://api.bilibili.com/x/web-interface/nav',
      2200
    );
    const json = (await resp.json()) as {
      data?: { wbi_img?: { img_url?: string; sub_url?: string } };
    };
    const imgKey = (json?.data?.wbi_img?.img_url || '').split('/').pop()?.split('.')[0] || '';
    const subKey = (json?.data?.wbi_img?.sub_url || '').split('/').pop()?.split('.')[0] || '';
    if (imgKey && subKey) {
      biliWbiCache.set(transportKey(), { imgKey, subKey, expiresAt: now + 30 * 60 * 1000 });
      return { imgKey, subKey };
    }
  } catch {
    // Non-fatal
  }
  return null;
}

function buildBilibiliWbiQuery(
  params: Record<string, string | number>,
  wbi: { imgKey: string; subKey: string } | null
): string {
  if (!wbi) {
    return Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
  }
  const native = getNativeCore();
  if (native) {
    const strParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      strParams[k] = String(v);
    }
    return native.signBilibiliWbi(strParams, wbi.imgKey, wbi.subKey, Math.floor(Date.now() / 1000));
  }
  const raw = wbi.imgKey + wbi.subKey;
  const mixinKey = BILI_WBI_MIXIN.map((i) => raw[i] || '')
    .join('')
    .slice(0, 32);
  const wts = Math.floor(Date.now() / 1000);
  const all: Record<string, string | number> = { ...params, wts };
  const query = Object.keys(all)
    .sort()
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`
    )
    .join('&');
  return `${query}&w_rid=${md5(query + mixinKey)}`;
}

async function ensureBilibiliLiveCookies(liveSession: Session): Promise<boolean> {
  try {
    const cookies = await liveSession.cookies.get({ domain: 'bilibili.com' });
    const hasSessdata = cookies.some((c) => c.name === 'SESSDATA' && Boolean(c.value));
    const hasBuvid3 = cookies.some((c) => c.name === 'buvid3' && Boolean(c.value));
    const hasLiveBuvid = cookies.some((c) => c.name === 'LIVE_BUVID' && Boolean(c.value));

    // After QR login on passport.bilibili.com, LIVE_BUVID / buvid3 may not exist yet;
    // warming live.bilibili.com once lets Bilibili mint full live session cookies natively.
    if (hasSessdata && (!hasBuvid3 || !hasLiveBuvid) && Date.now() - (biliWarmAt.get(transportKey()) ?? 0) > 30_000) {
      biliWarmAt.set(transportKey(), Date.now());
      await Promise.allSettled([
        sessionFetchWithTimeout(liveSession, 'https://api.bilibili.com/x/frontend/finger/spi', 1400)
          .then((r) => r.json())
          .then(async (j: { data?: { b_3?: string; b_4?: string } }) => {
            if (!hasBuvid3 && j?.data?.b_3) {
              await liveSession.cookies.set({
                url: 'https://www.bilibili.com',
                name: 'buvid3',
                value: j.data.b_3,
                domain: '.bilibili.com',
                path: '/',
              });
            }
            if (j?.data?.b_4) {
              await liveSession.cookies.set({
                url: 'https://www.bilibili.com',
                name: 'buvid4',
                value: j.data.b_4,
                domain: '.bilibili.com',
                path: '/',
              });
            }
          }),
        sessionFetchWithTimeout(liveSession, 'https://live.bilibili.com/', 1500).then((r) =>
          r.body?.cancel().catch(() => {})
        ),
      ]);
    }
    return hasSessdata;
  } catch {
    return false;
  }
}

async function getBilibiliAnchorName(uid: number | undefined): Promise<string | undefined> {
  if (!uid || !Number.isFinite(uid) || uid <= 0) return undefined;
  const cached = bilibiliAnchorCache.get(transportKey(uid));
  if (cached) return cached;
  try {
    const resp = await fetchWithTimeout(
      `https://api.live.bilibili.com/live_user/v1/Master/info?uid=${uid}`,
      {
        headers: {
          'User-Agent': DESKTOP_UA,
          Referer: 'https://live.bilibili.com/',
        },
      },
      1200
    );
    const json = (await resp.json()) as { data?: { info?: { uname?: string } } };
    const uname = json?.data?.info?.uname?.trim();
    if (uname) {
      bilibiliAnchorCache.set(transportKey(uid), uname);
      return uname;
    }
  } catch {
    // Non-fatal
  }
  return undefined;
}

async function extractBilibili(
  req: DirectStreamRequest,
  liveSession: Session
): Promise<DirectStreamResult> {
  const referer = `https://live.bilibili.com/${req.roomId}`;
  const targetQn = req.qualityId || (req.autoHighestQuality !== false ? '30000' : '400');

  // Step 1: Ensure live session cookies (SESSDATA/buvid3/LIVE_BUVID), resolve real long room_id, and fetch WBI keys in parallel.
  // Using liveSession.fetch() uses real Chromium TLS + the full persist:livehub cookie jar (including bili_ticket/_uuid/LIVE_BUVID).
  const [hasSessdata, wbiKeys, infoResp] = await Promise.all([
    ensureBilibiliLiveCookies(liveSession),
    getBilibiliWbiKeys(liveSession),
    sessionFetchWithTimeout(
      liveSession,
      `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(req.roomId)}`,
      2000
    )
      .then((r) => r.ok ? r.json() : null)
      .catch(() => null),
  ]);

  const infoEnvelope = infoResp as {
    code?: number;
    data?: {
      title?: string;
      live_status?: number;
      uid?: number;
      room_id?: number;
      area_name?: string;
      parent_area_name?: string;
      tags?: string;
    };
  } | null;
  const infoData = infoEnvelope?.code === undefined || infoEnvelope.code === 0 ? infoEnvelope?.data : undefined;
  const category = resolveBilibiliCategory(infoData);

  const cachedRid = bilibiliRealRidCache.get(transportKey(req.roomId));
  const realRid = String(infoData?.room_id || cachedRid?.realRid || req.roomId);
  if (infoData?.room_id) {
    bilibiliRealRidCache.set(transportKey(req.roomId), { realRid, uid: infoData.uid });
  }

  type BiliPlayInfoData = {
    uid?: number;
    room_id?: number;
    live_status?: number;
    playurl_info?: {
      playurl?: {
        g_qn_desc?: Array<{ qn: number; desc: string; eotf?: number; hdr_type?: number }>;
        stream?: Array<{
          protocol_name: string;
          format: Array<{
            format_name: string;
            codec: Array<{
              codec_name: string;
              current_qn: number;
              accept_qn: number[];
              base_url: string;
              url_info: Array<{ host: string; extra: string }>;
              hdr_type?: number;
              dolby_type?: number;
              drm?: boolean;
              video_codecs?: { base?: string };
              video_color_info?: { colorspace?: string };
            }>;
          }>;
        }>;
      };
    };
  };

  const supportsHevc =
    req.supportedCodecs?.hevcFlv !== undefined
      ? Boolean(req.supportedCodecs.hevcFlv)
      : req.supportsHevc !== false;
  const supportsAv1 = Boolean(req.supportedCodecs?.av1Flv);
  const reqCodecs = ['0', ...(supportsHevc ? ['1'] : []), ...(supportsAv1 ? ['2'] : [])].join(',');
  const fetchBiliPlayInfo = async (
    qnVal: string
  ): Promise<{ code?: number; message?: string; data?: BiliPlayInfoData } | null> => {
    const playQuery = buildBilibiliWbiQuery(
      {
        room_id: realRid,
        no_playurl: 0,
        mask: 1,
        qn: qnVal,
        platform: 'web',
        protocol: '0,1',
        format: '0,1,2',
        codec: reqCodecs,
        dolby: 5,
        panorama: 1,
        ptype: 8,
      },
      wbiKeys
    );
    try {
      const playResp = await sessionFetchWithTimeout(
        liveSession,
        `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?${playQuery}`,
        5500
      ).then((r) => r.json());
      return (playResp as { code?: number; message?: string; data?: BiliPlayInfoData }) || null;
    } catch {
      return null;
    }
  };

  type CodecEntry = {
    formatName: string;
    codecName: string;
    currentQn: number;
    acceptQn: number[];
    urls: string[];
    isHdr: boolean;
    drm: boolean;
  };

  const requestedQnNum = req.qualityId ? Number(req.qualityId) : NaN;
  const hasExplicitReqQn = Number.isFinite(requestedQnNum) && requestedQnNum > 0;
  const codecPriority = (c: string) => (c === 'avc' ? 0 : c === 'hevc' ? 1 : c === 'av1' ? 2 : 3);
  const sortBestEntry = (entries: CodecEntry[], preferFmp4: boolean) =>
    [...entries].sort((a, b) => {
      if (hasExplicitReqQn) {
        const aExact = a.currentQn === requestedQnNum ? 0 : 1;
        const bExact = b.currentQn === requestedQnNum ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        const aDiff = Math.abs(a.currentQn - requestedQnNum);
        const bDiff = Math.abs(b.currentQn - requestedQnNum);
        if (aDiff !== bDiff) return aDiff - bDiff;
      }
      if (b.currentQn !== a.currentQn) return b.currentQn - a.currentQn;
      if (preferFmp4) {
        const fa = a.formatName === 'fmp4' ? 0 : 1;
        const fb = b.formatName === 'fmp4' ? 0 : 1;
        if (fa !== fb) return fa - fb;
      }
      return codecPriority(a.codecName) - codecPriority(b.codecName);
    });

  const canPlayCodec = (codecName: string) =>
    codecName === 'avc' ||
    (codecName === 'hevc' && supportsHevc) ||
    (codecName === 'av1' && supportsAv1);

  const parseBiliStreams = (data: BiliPlayInfoData | undefined) => {
    const playurl = data?.playurl_info?.playurl;
    const descMap = new Map<number, string>();
    const hdrQnSet = new Set<number>();
    for (const item of playurl?.g_qn_desc || []) {
      if (!descMap.has(item.qn) || item.eotf === 0) {
        descMap.set(item.qn, item.desc);
      }
      if ((item.eotf ?? 0) > 0 || (item.hdr_type ?? 0) > 0) {
        hdrQnSet.add(item.qn);
      }
    }
    const flvEntries: CodecEntry[] = [];
    const hlsEntries: CodecEntry[] = [];
    for (const st of playurl?.stream || []) {
      for (const fmt of st.format || []) {
        for (const cd of fmt.codec || []) {
          const sortedUrls = [...(cd.url_info || [])]
            .sort((a, b) => scoreBilibiliHost(a.host) - scoreBilibiliHost(b.host))
            .map((u) => `${u.host}${cd.base_url}${u.extra}`);
          if (sortedUrls.length === 0) continue;
          const isHdr = Boolean(
            (cd.hdr_type && cd.hdr_type > 0) ||
              (cd.dolby_type && cd.dolby_type > 0) ||
              /pq|hlg|2020/i.test(cd.video_color_info?.colorspace || '') ||
              /^(hvc1|hev1)\.2\./i.test(cd.video_codecs?.base || '') ||
              hdrQnSet.has(cd.current_qn)
          );
          const entry: CodecEntry = {
            formatName: fmt.format_name,
            codecName: cd.codec_name,
            currentQn: cd.current_qn,
            acceptQn: cd.accept_qn || [],
            urls: sortedUrls,
            isHdr,
            drm: Boolean(cd.drm),
          };
          if (fmt.format_name === 'flv') flvEntries.push(entry);
          else hlsEntries.push(entry);
        }
      }
    }

    // Strictly exclude DRM and unsupported codecs across both protocols (never resurrect unplayable codecs).
    // In automatic mode, also exclude 10-bit PQ HDR / Dolby streams so 8-bit SDR displays never gray-wash or fail decode.
    const codecCompatibleFlv = req.supportedContainers?.flv === false
      ? [] : flvEntries.filter((e) => !e.drm && canPlayCodec(e.codecName));
    const codecCompatibleHls = req.supportedContainers?.hls === false
      ? [] : hlsEntries.filter((e) => !e.drm && canPlayCodec(e.codecName));
    const sdrFlv = codecCompatibleFlv.filter((e) => !e.isHdr);
    const sdrHls = codecCompatibleHls.filter((e) => !e.isHdr);
    const allowHdrExplicit =
      hasExplicitReqQn &&
      [...codecCompatibleFlv, ...codecCompatibleHls].some((e) => e.currentQn === requestedQnNum && e.isHdr);
    const usableFlvEntries = allowHdrExplicit ? codecCompatibleFlv : sdrFlv;
    const usableHlsEntries = allowHdrExplicit ? codecCompatibleHls : sdrHls;

    const flvCodec = sortBestEntry(usableFlvEntries, false)[0];
    const hlsCodec = sortBestEntry(usableHlsEntries, true)[0];
    const flvExactMatch = Boolean(hasExplicitReqQn && flvCodec && flvCodec.currentQn === requestedQnNum);
    const hlsExactMatch = Boolean(hasExplicitReqQn && hlsCodec && hlsCodec.currentQn === requestedQnNum);
    const useHlsAsPrimary = Boolean(
      hlsCodec &&
        (!flvCodec ||
          (hlsExactMatch && !flvExactMatch) ||
          (!flvExactMatch && hlsCodec.currentQn > flvCodec.currentQn))
    );
    const primary = useHlsAsPrimary ? hlsCodec : flvCodec || hlsCodec;

    const rawPlayableAcceptQns = Array.from(
      new Set([...codecCompatibleFlv, ...codecCompatibleHls].flatMap((e) => e.acceptQn))
    ).filter((qn) => {
      if (hdrQnSet.has(qn) && (!hasExplicitReqQn || qn !== requestedQnNum)) return false;
      if (!supportsHevc && !supportsAv1 && qn > 10000) return false;
      return true;
    });
    if (primary && !rawPlayableAcceptQns.includes(primary.currentQn)) {
      rawPlayableAcceptQns.push(primary.currentQn);
    }
    const allAcceptQns = rawPlayableAcceptQns.sort((a, b) => b - a);

    return {
      descMap,
      flvEntries,
      hlsEntries,
      usableFlvEntries,
      usableHlsEntries,
      flvCodec,
      hlsCodec,
      useHlsAsPrimary,
      primary,
      allAcceptQns,
    };
  };

  // Step 2: Request getRoomPlayInfo with real long room_id, supported codecs, WBI signature, and full Chromium session cookies.
  const firstPlayEnvelope = await fetchBiliPlayInfo(targetQn);
  let playData = firstPlayEnvelope?.data;

  const title = infoData?.title;
  const uid = playData?.uid ?? infoData?.uid ?? cachedRid?.uid;
  const playFailed = !playData || (firstPlayEnvelope?.code !== undefined && firstPlayEnvelope.code !== 0);
  const liveStatus = (playFailed ? undefined : playData?.live_status) ?? infoData?.live_status;

  // 只有可信的非直播状态才能结束正在播放的流，接口异常或状态缺失均可重试。
  if (playFailed || liveStatus !== 1) {
    const anchorName = await getBilibiliAnchorName(uid);
    const offline = liveStatus === 0 || liveStatus === 2;
    return {
      ok: false,
      platform: 'bilibili',
      roomId: req.roomId,
      canonicalRoomId: String(playData?.room_id || realRid),
      status: offline ? 'offline' : 'error',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: offline ? '主播暂未开播' : firstPlayEnvelope?.message || 'B站播放接口响应异常，正在重试',
    };
  }

  let parsedStreams = parseBiliStreams(playData);

  // Guard against Bilibili's classic getRoomPlayInfo fallback bug: requesting qn=30000 on a room whose
  // accept_qn only goes up to 10000/20000 (or 250/400 when logged out, or where 30000 is PQ HDR) can drop
  // to qn=150/250 or return only HDR. Retry with the highest supported SDR playable qn from accept_qn!
  if (
    !hasExplicitReqQn &&
    req.autoHighestQuality !== false &&
    parsedStreams.allAcceptQns.length > 0
  ) {
    const currentQn = parsedStreams.primary?.currentQn ?? -1;
    const retryCandidates = parsedStreams.allAcceptQns
      .filter((qn) => qn > currentQn && String(qn) !== targetQn && (hasSessdata || qn <= 400))
      .slice(0, 2);
    for (const candidateQn of retryCandidates) {
      const upgradedEnv = await fetchBiliPlayInfo(String(candidateQn));
      if (!upgradedEnv?.data || (upgradedEnv.code !== undefined && upgradedEnv.code !== 0)) continue;
      const upgraded = parseBiliStreams(upgradedEnv.data);
      const prevQn = parsedStreams.primary?.currentQn ?? -1;
      if (upgraded.primary && upgraded.primary.currentQn > prevQn) {
        playData = upgradedEnv.data;
        parsedStreams = upgraded;
        if (upgraded.primary.currentQn >= candidateQn) break;
      }
    }
  }

  const {
    descMap,
    usableFlvEntries,
    usableHlsEntries,
    flvCodec,
    hlsCodec,
    useHlsAsPrimary,
    primary,
    allAcceptQns,
  } = parsedStreams;

  if (!primary) {
    const anchorName = await getBilibiliAnchorName(uid);
    const hadRawStreams =
      parsedStreams.flvEntries.length > 0 || parsedStreams.hlsEntries.length > 0;
    return {
      ok: false,
      platform: 'bilibili',
      roomId: req.roomId,
      canonicalRoomId: String(playData?.room_id || realRid),
      status: 'error',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: hadRawStreams ? '当前设备不支持该直播间的视频编码格式' : '未获取到 B站可用直播流',
    };
  }

  const activeCodec = primary;
  const maxLines = Math.max(1, activeCodec.urls.length);
  let lineIdx = Math.min(
    Math.max(0, Number.parseInt(req.lineId || '0', 10) || 0),
    Math.max(0, maxLines - 1)
  );
  let fastestActiveUrl: string | undefined;

  // If user/failover explicitly selected another line, invalidate cached CDN preference
  if (req.lineId) {
    if (!extractorTransport.getStore()) cachedFastBiliHost = null;
  }
  // Run anchor-name lookup in parallel with CDN racing so metadata adds 0ms to startup!
  const shouldRace = !req.lineId && activeCodec.urls.length > 1;
  const [anchorName, raced] = await Promise.all([
    getBilibiliAnchorName(uid),
    shouldRace
      ? raceFastestBilibiliUrl(
          activeCodec.urls,
          {
            'User-Agent': DESKTOP_UA,
            Referer: referer,
          },
          {
            enforcePublic: req.enforcePublicStreamProbe,
            allowLoopbackForTest: req.allowLoopbackProbeForTest,
          }
        )
      : Promise.resolve(null),
  ]);

  if (raced) {
    lineIdx = raced.index;
    fastestActiveUrl = raced.finalUrl;
    recordDiagnostic(
      'info',
      'stream',
      `[bilibili#${req.roomId}] 测速择优命中线路 ${lineIdx + 1}（${raced.ms}ms，${useHlsAsPrimary ? 'HLS-fMP4' : 'FLV'} qn=${primary.currentQn}）`
    );
  }

  const flvUrl = useHlsAsPrimary
    ? undefined
    : fastestActiveUrl || flvCodec?.urls[Math.min(lineIdx, flvCodec.urls.length - 1)];

  // When primary stream is non-AVC (whether FLV HEVC/AV1 or HLS HEVC/AV1), keep same-packet SDR AVC FLV/HLS ready for decode fallback!
  const bestAvcFlv = sortBestEntry(
    usableFlvEntries.filter((e) => e.codecName === 'avc' && !e.isHdr),
    false
  )[0];
  const bestAvcHls = sortBestEntry(
    usableHlsEntries.filter((e) => e.codecName === 'avc' && !e.isHdr),
    true
  )[0];
  const primaryIsNonAvc = primary.codecName !== 'avc';
  const flvFallbackUrl =
    primaryIsNonAvc && bestAvcFlv
      ? bestAvcFlv.urls[Math.min(lineIdx, bestAvcFlv.urls.length - 1)]
      : undefined;
  const flvFallbackQualityId =
    flvFallbackUrl && bestAvcFlv && bestAvcFlv.currentQn !== primary.currentQn
      ? String(bestAvcFlv.currentQn)
      : undefined;

  const secondaryHlsEntry =
    !useHlsAsPrimary && primaryIsNonAvc && bestAvcHls ? bestAvcHls : hlsCodec;
  const hlsUrl = useHlsAsPrimary
    ? fastestActiveUrl || hlsCodec?.urls[Math.min(lineIdx, hlsCodec.urls.length - 1)]
    : secondaryHlsEntry?.urls[Math.min(lineIdx, secondaryHlsEntry.urls.length - 1)];

  const displayQns = allAcceptQns.length > 0 ? allAcceptQns : [primary.currentQn];

  const qualities: StreamOptionItem[] = displayQns.map((qn) => ({
    id: String(qn),
    label: descMap.get(qn) || `${qn}P`,
    active: qn === primary.currentQn,
    locked: !hasSessdata && qn > Math.max(250, primary.currentQn),
  }));

  const lines: StreamOptionItem[] = Array.from({ length: maxLines }, (_, i) => {
    const sampleUrl = activeCodec.urls[i] || '';
    return {
      id: String(i),
      label: labelBilibiliUrl(sampleUrl, i),
      active: i === lineIdx,
    };
  });

  recordDiagnostic(
    'info',
    'stream',
    `[bilibili#${req.roomId}] realRid=${realRid} ${hasSessdata ? '已登录' : '未登录'} 请求qn=${targetQn} -> 实际qn=${primary.currentQn} (${primary.formatName}/${primary.codecName})`
  );

  return {
    ok: true,
    platform: 'bilibili',
    roomId: req.roomId,
    canonicalRoomId: String(playData?.room_id || realRid),
    status: 'live',
    title,
    anchorName,
    category,
    flvUrl,
    flvCodec: flvUrl ? directStreamCodec(flvCodec?.codecName) : undefined,
    ...(flvFallbackUrl ? { flvFallbackUrl } : {}),
    ...(flvFallbackQualityId ? { flvFallbackQualityId } : {}),
    hlsUrl,
    hlsCodec: hlsUrl ? directStreamCodec(secondaryHlsEntry?.codecName) : undefined,
    referer,
    qualities,
    lines,
  };
}

// 斗鱼房间级签名脚本缓存（只缓存脚本文本；执行一律在 sandbox 渲染进程内完成，见 douyu-signer.ts）
const DOUYU_ENC_CACHE_TTL_MS = 20 * 60 * 1000;
const MAX_DOUYU_ENC_ENTRIES = 32;

interface DouyuEncEntry {
  code: string;
  expiresAt: number;
}

const douyuSignerCache = new Map<string, DouyuEncEntry>();

export function cleanupStreamExtractor(): void {
  douyuSignerCache.clear();
  xhsInFlightRequests.clear();
  xhsShortMetaCache.clear();
  xhsEndedRoomCache.clear();
  xhsActiveRooms.clear();
  xhsRateLimits.clear();
  disposeDouyuSigner();
}

async function extractDouyu(
  req: DirectStreamRequest,
  liveSession: Session
): Promise<DirectStreamResult> {
  if (req.supportedContainers?.flv === false) {
    return { ok: false, platform: 'douyu', roomId: req.roomId, status: 'error', qualities: [], lines: [],
      referer: 'https://www.douyu.com/', error: '当前浏览器不支持斗鱼直连使用的 FLV 容器' };
  }
  const restricted = Boolean(extractorTransport.getStore());
  const resolved = await resolveDouyuRealRidInternal(req.roomId);
  const rid = resolved.rid;
  const playUrl = `https://www.douyu.com/lapi/live/getH5Play/${encodeURIComponent(rid)}`;
  const douyuCookies = await liveSession.cookies.get(
    restricted ? { url: playUrl } : { domain: 'douyu.com' }
  ).catch(() => []);
  const dedupDouyu = new Map<string, string>();
  for (const c of douyuCookies) {
    if (!c.name || !c.value) continue;
    if (!dedupDouyu.has(c.name) || (c.domain || '').startsWith('.')) {
      dedupDouyu.set(c.name, c.value);
    }
  }
  const hasDouyuAuth = Boolean(
    dedupDouyu.get('acf_auth') || dedupDouyu.get('dy_auth') || dedupDouyu.get('acf_uid')
  );
  const cookieDid = dedupDouyu.get('dy_did') || dedupDouyu.get('acf_did');
  const cookie = Array.from(dedupDouyu.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  const referer = `https://www.douyu.com/${rid}`;
  const commonHeaders: Record<string, string> = {
    'User-Agent': DESKTOP_UA,
    Referer: referer,
    ...(!restricted && cookie ? { Cookie: cookie } : {}),
  };

  const douyuFetchJson = async <T>(
    url: string,
    init: RequestInit = {},
    timeoutMs = 6500
  ): Promise<T> => {
    const sessionJson = async () => {
      const response = await sessionFetchWithTimeout(liveSession, url, timeoutMs, init);
      return (await response.json()) as T;
    };
    try {
      return await sessionJson();
    } catch {
      if (restricted) return sessionJson();
      const resp = await fetchWithTimeout(
        url,
        {
          ...init,
          headers: {
            ...commonHeaders,
            ...(init.headers as Record<string, string> | undefined),
          },
        },
        timeoutMs
      );
      return (await resp.json()) as T;
    }
  };

  const roomInfo =
    resolved.room ?? (await fetchDouyuBetard(rid, cookie ? { Cookie: cookie } : {}, liveSession));
  const title = roomInfo?.room_name;
  const anchorName = roomInfo?.nickname;
  const category = (roomInfo?.second_lvl_name || roomInfo?.cate_name || '').trim() || undefined;

  if (roomInfo && roomInfo.show_status !== 1) {
    return {
      ok: false,
      platform: 'douyu',
      roomId: req.roomId,
      status: 'offline',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: '主播暂未开播',
    };
  }

  const getDouyuSigner = async (
    forceRefresh = false
  ): Promise<{ code: string | null; fromCache: boolean }> => {
    const now = Date.now();
    const cached = !forceRefresh ? douyuSignerCache.get(transportKey(rid)) : undefined;
    if (cached && now < cached.expiresAt) {
      // Promote MRU
      douyuSignerCache.delete(transportKey(rid));
      douyuSignerCache.set(transportKey(rid), cached);
      return { code: cached.code, fromCache: true };
    }
    douyuSignerCache.delete(transportKey(rid));
    const encRes = await douyuFetchJson<{ data?: Record<string, string> }>(
      `https://www.douyu.com/swf_api/homeH5Enc?rids=${encodeURIComponent(rid)}`
    );
    const freshCode = encRes?.data?.[`room${rid}`] || '';
    if (!freshCode) {
      return { code: null, fromCache: false };
    }
    while (douyuSignerCache.size >= MAX_DOUYU_ENC_ENTRIES) {
      const oldestKey = douyuSignerCache.keys().next().value;
      if (!oldestKey) break;
      douyuSignerCache.delete(oldestKey);
    }
    douyuSignerCache.set(transportKey(rid), { code: freshCode, expiresAt: now + DOUYU_ENC_CACHE_TTL_MS });
    return { code: freshCode, fromCache: false };
  };

  let { code: signerCode, fromCache: usedCachedEnc } = await getDouyuSigner(false);
  if (!signerCode) {
    return {
      ok: false,
      platform: 'douyu',
      roomId: req.roomId,
      status: 'error',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: '未获取到斗鱼签名脚本',
    };
  }

  const did = cookieDid || '10000000000000000000000000001501';
  let signQuery = await signDouyuQuery(rid, did, Math.floor(Date.now() / 1000), signerCode);
  recordDiagnostic(
    'info',
    'stream',
    `[douyu#${rid}] 签名结果：${signQuery ? signQuery.slice(0, 120) : '(空)'} | did=${did} | auth=${hasDouyuAuth ? 'yes' : 'no'}`
  );

  const targetRate = req.qualityId ?? (req.autoHighestQuality !== false ? '0' : '2');
  const targetCdn = req.lineId || '';

  type DouyuPlayRes = {
    error?: number;
    msg?: string;
    data?: {
      rtmp_url?: string;
      rtmp_live?: string;
      rtmp_cdn?: string;
      rate?: number;
      multirates?: Array<{ name: string; rate: number }>;
      cdnsWithName?: Array<{ name: string; cdn: string }>;
    };
  };

  const requestDouyuPlay = (rateVal: string) => {
    const body = `${signQuery}&cdn=${encodeURIComponent(targetCdn)}&rate=${encodeURIComponent(rateVal)}&ver=Douyu_223061205&iar=0&ive=0&hevc=0&fa=0`;
    return douyuFetchJson<DouyuPlayRes>(playUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
  };

  let playRes = signQuery ? await requestDouyuPlay(targetRate) : null;
  if (usedCachedEnc && (!playRes || (playRes.error !== 0 && playRes.error !== -5))) {
    douyuSignerCache.delete(transportKey(rid));
    const refreshed = await getDouyuSigner(true);
    if (refreshed.code) {
      signerCode = refreshed.code;
      signQuery = await signDouyuQuery(rid, did, Math.floor(Date.now() / 1000), signerCode);
      if (signQuery) {
        playRes = await requestDouyuPlay(targetRate);
      }
    }
  }

  recordDiagnostic(
    'info',
    'stream',
    `[douyu#${rid}] getH5Play 响应：error=${playRes?.error ?? 'null'} msg=${playRes?.msg ?? ''} hasData=${Boolean(playRes?.data)} rtmp=${playRes?.data?.rtmp_url ?? ''} live=${playRes?.data?.rtmp_live ?? ''}`
  );

  if (!playRes || playRes.error !== 0 || !playRes.data?.rtmp_url || !playRes.data?.rtmp_live) {
    const isOffline = playRes?.error === -5;
    return {
      ok: false,
      platform: 'douyu',
      roomId: req.roomId,
      status: isOffline ? 'offline' : 'error',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: playRes?.msg || '获取斗鱼直播流失败',
    };
  }

  // If rate=0 (原画) was restricted and Douyu dropped all the way down to 高清(rate=2),
  // probe intermediate bitrates from highest to lowest (e.g. 蓝光8M -> 蓝光4M -> 超清) until we unlock the sharpest stream.
  if (!req.qualityId && req.autoHighestQuality !== false && targetRate === '0') {
    const initialRates = playRes.data.multirates || [];
    const initialRateVal = playRes.data.rate;
    const curIdx = initialRates.findIndex((m) => m.rate === initialRateVal);
    if (curIdx > 1) {
      const candidates = initialRates
        .slice(0, curIdx)
        .filter((m) => m.rate !== 0)
        .slice(0, 3);
      for (const candidate of candidates) {
        try {
          const retryRes = await requestDouyuPlay(String(candidate.rate));
          if (retryRes?.error === 0 && retryRes.data?.rtmp_url && retryRes.data?.rtmp_live) {
            const retryIdx = (retryRes.data.multirates || initialRates).findIndex(
              (m) => m.rate === retryRes.data?.rate
            );
            if (retryIdx >= 0 && retryIdx < curIdx) {
              playRes = retryRes;
              break;
            }
          }
        } catch {
          // Try next intermediate tier
        }
      }
    }
  }

  const d = playRes.data!;
  const flvUrl = `${d.rtmp_url}/${d.rtmp_live}`;

  const multirates = d.multirates || [];
  const activeIdx = multirates.findIndex((m) => m.rate === d.rate);
  const requestedRateNum = Number(targetRate);
  const downgradedHighest =
    !hasDouyuAuth &&
    activeIdx > 0 &&
    (targetRate === '0' ||
      (Number.isFinite(requestedRateNum) &&
        multirates.findIndex((m) => m.rate === requestedRateNum) < activeIdx));

  const qualities: StreamOptionItem[] = multirates.map((m, idx) => ({
    id: String(m.rate),
    label: m.name,
    active: m.rate === d.rate,
    locked: !hasDouyuAuth && ((downgradedHighest && idx < activeIdx) || (m.rate === 0 && d.rate !== 0)),
  }));
  if (qualities.length > 0 && !qualities.some((q) => q.active)) {
    qualities[0].active = true;
  }

  const lines: StreamOptionItem[] = (d.cdnsWithName || []).map((c) => ({
    id: c.cdn,
    label: c.name || c.cdn,
    active: c.cdn === d.rtmp_cdn,
  }));

  recordDiagnostic(
    'info',
    'stream',
    `[douyu#${rid}] ${hasDouyuAuth ? '已登录' : '未登录'} 请求rate=${targetRate} -> 实际rate=${d.rate} (cdn=${d.rtmp_cdn || ''})`
  );

  return {
    ok: true,
    platform: 'douyu',
    roomId: req.roomId,
    status: 'live',
    title,
    anchorName,
    category,
    flvUrl,
    flvCodec: 'avc',
    referer,
    qualities,
    lines,
  };
}

function buildDouyinEnterUrl(webRid: string): string {
  const query =
    'aid=6383&app_name=douyin_web&live_id=1' +
    '&device_platform=web&language=zh-CN&enter_from=web_live&cookie_enabled=true' +
    '&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32' +
    `&browser_name=Chrome&browser_version=${DOUYIN_WEB_BROWSER_VERSION}` +
    `&web_rid=${encodeURIComponent(webRid)}`;
  const aBogus = signDouyinAbogus(query, '', DOUYIN_WEB_UA);
  return `https://live.douyin.com/webcast/room/web/enter/?${query}&a_bogus=${encodeURIComponent(aBogus)}`;
}

async function extractDouyin(req: DirectStreamRequest): Promise<DirectStreamResult> {
  const referer = `https://live.douyin.com/${req.roomId}`;
  const supportsHevc = Boolean(req.supportedCodecs?.hevcFlv ?? req.supportsHevc);
  const supportsAv1 = Boolean(req.supportedCodecs?.av1Flv);

  type DouyinEnterResponse = {
    status_code?: number;
    data?: {
      user?: { nickname?: string };
      partition_road_map?: {
        partition?: { title?: string };
        sub_partition?: { title?: string };
      };
      data?: Array<{
        status?: number;
        title?: string;
        stream_url?: {
          flv_pull_url?: Record<string, string>;
          hls_pull_url_map?: Record<string, string>;
          live_core_sdk_data?: {
            pull_data?: {
              stream_data?: string;
              options?: {
                qualities?: Array<{
                  name?: string;
                  sdk_key?: string;
                  level?: number;
                  resolution?: string;
                  v_bit_rate?: number;
                  fps?: number;
                  disable?: number;
                }>;
              };
            };
          };
        };
      }>;
    };
  };

  const fetchEnterJson = async (forceRefresh: boolean): Promise<DouyinEnterResponse | null> => {
    const cookieHeader = await getDouyinCookieHeader(forceRefresh);
    const resp = await fetchWithTimeout(buildDouyinEnterUrl(req.roomId), {
      headers: {
        'User-Agent': DOUYIN_WEB_UA,
        Referer: referer,
        Cookie: cookieHeader,
      },
    });
    const raw = (await resp.text()).trim();
    if (!raw || !raw.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(raw) as DouyinEnterResponse;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };

  let json = await fetchEnterJson(false);
  if (!json?.data) {
    json = await fetchEnterJson(true);
  }
  if (!json?.data) {
    return {
      ok: false,
      platform: 'douyin',
      roomId: req.roomId,
      status: 'error',
      referer,
      qualities: [],
      lines: [],
      error: '抖音接口返回空或触发风控，可重试或切网页模式',
    };
  }

  const room = json?.data?.data?.[0];
  const title = room?.title;
  const anchorName = json?.data?.user?.nickname;
  const category =
    (
      json?.data?.partition_road_map?.sub_partition?.title ||
      json?.data?.partition_road_map?.partition?.title ||
      ''
    ).trim() || undefined;

  if (!room || room.status !== 2) {
    return {
      ok: false,
      platform: 'douyin',
      roomId: req.roomId,
      status: 'offline',
      title,
      anchorName,
      category,
      referer,
      qualities: [],
      lines: [],
      error: '主播暂未开播',
    };
  }

  // Prefer live_core_sdk_data (which includes true 'origin' / 'uhd' / official level order & backup CDN);
  // fall back to flv_pull_url / hls_pull_url_map
  type DouyinNode = { flv?: string; hls?: string; sdk_params?: string };
  const flvMainMap = new Map<string, string>();
  const flvBackupMap = new Map<string, string>();
  const hlsMainMap = new Map<string, string>();
  const hlsBackupMap = new Map<string, string>();
  const bitrateMap = new Map<string, number>();
  const levelMap = new Map<string, number>();
  const labelMap = new Map<string, string>();
  const nonAvcOnlySet = new Set<string>();
  const supportsFlv = req.supportedContainers?.flv !== false;
  const supportsHls = req.supportedContainers?.hls !== false;
  const codecByUrl = new Map<string, DirectStreamCodec>();
  const confirmedAvcFlvMap = new Map<string, string>();

  const toHttps = (u?: string) => (u ? u.replace(/^http:\/\//i, 'https://') : undefined);
  const parseSdkParams = (raw?: string): { vbitrate?: number; VCodec?: string; resolution?: string; fps?: number } => {
    if (!raw) return {};
    try {
      return JSON.parse(raw) as { vbitrate?: number; VCodec?: string; resolution?: string; fps?: number };
    } catch {
      return {};
    }
  };
  const isHevcCodec = (vcodec?: string) => Boolean(vcodec && /265|hevc|bytevc1/i.test(vcodec));
  const isAv1Codec = (vcodec?: string) => Boolean(vcodec && /av1/i.test(vcodec));
  const isConfirmedAvcCodec = (vcodec?: string) => Boolean(vcodec && /264|avc/i.test(vcodec));
  const rememberCodec = (url: string | undefined, value?: string) => {
    if (!url) return;
    if (isAv1Codec(value)) codecByUrl.set(url, 'av1');
    else if (isHevcCodec(value)) codecByUrl.set(url, 'hevc');
    else if (isConfirmedAvcCodec(value)) codecByUrl.set(url, 'avc');
  };
  const canPlayNodeCodec = (vcodec?: string) => {
    if (isAv1Codec(vcodec)) return supportsAv1;
    if (isHevcCodec(vcodec)) return supportsHevc;
    return true;
  };

  const optionQualities = room.stream_url?.live_core_sdk_data?.pull_data?.options?.qualities || [];
  const optionEnabledKeys = new Set<string>();
  const disabledKeys = new Set<string>();
  for (const q of optionQualities) {
    if (!q.sdk_key || q.sdk_key === 'ao') continue;
    if (q.disable === 1) {
      disabledKeys.add(q.sdk_key);
      continue;
    }
    optionEnabledKeys.add(q.sdk_key);
    if (typeof q.level === 'number' && Number.isFinite(q.level)) {
      levelMap.set(q.sdk_key, q.level);
    }
    if (typeof q.v_bit_rate === 'number' && Number.isFinite(q.v_bit_rate) && q.v_bit_rate > 0) {
      bitrateMap.set(q.sdk_key, q.v_bit_rate);
    }
    if (q.name?.trim()) {
      const fpsTag =
        q.fps && q.fps >= 50 && !/\d+\s*帧|fps/i.test(q.name)
          ? ` ${Math.round(q.fps)}帧`
          : '';
      labelMap.set(q.sdk_key, `${q.name.trim()}${fpsTag}`);
    }
  }

  const sdkRaw = room.stream_url?.live_core_sdk_data?.pull_data?.stream_data;
  let sawSdkStreamEntries = false;
  if (sdkRaw) {
    try {
      const parsed = JSON.parse(sdkRaw) as {
        data?: Record<string, { main?: DouyinNode; backup?: DouyinNode }>;
      };
      for (const [key, val] of Object.entries(parsed.data || {})) {
        if (key === 'ao' || disabledKeys.has(key)) continue;
        // Skip hidden ultra-low 360p 'md' tier when Douyin's own options.qualities excludes it
        if (key === 'md' && optionEnabledKeys.size > 0 && !optionEnabledKeys.has('md')) continue;

        const hasMain = Boolean(val?.main?.flv || val?.main?.hls);
        const hasBak = Boolean(val?.backup?.flv || val?.backup?.hls);
        if (hasMain || hasBak) sawSdkStreamEntries = true;
        const mainSp = parseSdkParams(val?.main?.sdk_params);
        const bakSp = parseSdkParams(val?.backup?.sdk_params);
        const mainNonAvc = hasMain && (isHevcCodec(mainSp.VCodec) || isAv1Codec(mainSp.VCodec));
        const bakNonAvc = hasBak && (isHevcCodec(bakSp.VCodec) || isAv1Codec(bakSp.VCodec));
        const mainPlayable = hasMain && canPlayNodeCodec(mainSp.VCodec);
        const bakPlayable = hasBak && canPlayNodeCodec(bakSp.VCodec);

        let primaryFlv = supportsFlv ? toHttps(val?.main?.flv) : undefined;
        let secondaryFlv = supportsFlv ? toHttps(val?.backup?.flv) : undefined;
        let primaryHls = supportsHls ? toHttps(val?.main?.hls) : undefined;
        let secondaryHls = supportsHls ? toHttps(val?.backup?.hls) : undefined;
        rememberCodec(primaryFlv, mainSp.VCodec);
        rememberCodec(primaryHls, mainSp.VCodec);
        rememberCodec(secondaryFlv, bakSp.VCodec);
        rememberCodec(secondaryHls, bakSp.VCodec);

        // Record any explicitly declared H.264 FLV on this tier for decode-failure fallback
        if (primaryFlv && isConfirmedAvcCodec(mainSp.VCodec)) {
          confirmedAvcFlvMap.set(key, primaryFlv);
        } else if (secondaryFlv && isConfirmedAvcCodec(bakSp.VCodec)) {
          confirmedAvcFlvMap.set(key, secondaryFlv);
        }

        const allPresentNonAvc =
          (hasMain || hasBak) && (!hasMain || mainNonAvc) && (!hasBak || bakNonAvc);
        if (allPresentNonAvc) {
          nonAvcOnlySet.add(key);
        }

        if (!mainPlayable && bakPlayable && hasBak) {
          primaryFlv = secondaryFlv;
          secondaryFlv = undefined;
          primaryHls = secondaryHls;
          secondaryHls = undefined;
        } else if (mainPlayable && !bakPlayable) {
          secondaryFlv = undefined;
          secondaryHls = undefined;
        } else if (!mainPlayable && !bakPlayable) {
          // Neither main nor backup is supported by MSE; never leak unplayable codecs into FLV or HLS maps
          primaryFlv = undefined;
          secondaryFlv = undefined;
          primaryHls = undefined;
          secondaryHls = undefined;
        }

        if (!primaryFlv && secondaryFlv) {
          primaryFlv = secondaryFlv;
          secondaryFlv = undefined;
        }
        if (!primaryHls && secondaryHls) {
          primaryHls = secondaryHls;
          secondaryHls = undefined;
        }

        if (primaryFlv) {
          flvMainMap.set(key, primaryFlv);
        }
        if (secondaryFlv && secondaryFlv !== primaryFlv) {
          flvBackupMap.set(key, secondaryFlv);
        }
        if (primaryHls) {
          hlsMainMap.set(key, primaryHls);
        }
        if (secondaryHls && secondaryHls !== primaryHls) {
          hlsBackupMap.set(key, secondaryHls);
        }

        if (
          !bitrateMap.has(key) &&
          typeof mainSp.vbitrate === 'number' &&
          Number.isFinite(mainSp.vbitrate)
        ) {
          bitrateMap.set(key, mainSp.vbitrate);
        }
      }
    } catch {
      // Ignore malformed SDK stream_data
    }
  }

  if (!sawSdkStreamEntries && flvMainMap.size === 0 && hlsMainMap.size === 0) {
    for (const [k, v] of Object.entries(room.stream_url?.flv_pull_url || {})) {
      if (supportsFlv && v && !disabledKeys.has(k)) flvMainMap.set(k, toHttps(v) || v);
    }
    for (const [k, v] of Object.entries(room.stream_url?.hls_pull_url_map || {})) {
      if (supportsHls && v && !disabledKeys.has(k)) hlsMainMap.set(k, toHttps(v) || v);
    }
  }

  const allKeys = Array.from(new Set([...flvMainMap.keys(), ...hlsMainMap.keys()])).sort((a, b) => {
    // 1. Prefer Douyin's official options.qualities level descending (handles new 2K/4K/60fps keys automatically!)
    const la = levelMap.get(a);
    const lb = levelMap.get(b);
    if (la !== undefined && lb !== undefined && la !== lb) return lb - la;
    // 2. Fallback to bitrate descending when levels aren't both present
    const ba = bitrateMap.get(a) ?? 0;
    const bb = bitrateMap.get(b) ?? 0;
    if (la === undefined && lb === undefined && ba !== bb) return bb - ba;
    // 3. Final deterministic order via DOUYIN_QUALITY_ORDER
    const ia = DOUYIN_QUALITY_ORDER.indexOf(a);
    const ib = DOUYIN_QUALITY_ORDER.indexOf(b);
    const ra = ia === -1 ? 99 : ia;
    const rb = ib === -1 ? 99 : ib;
    if (ra !== rb) return ra - rb;
    return bb - ba;
  });

  if (allKeys.length === 0) {
    return {
      ok: false,
      platform: 'douyin',
      roomId: req.roomId,
      status: 'error',
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: sawSdkStreamEntries
        ? '当前设备不支持该直播间的视频编码格式'
        : '未解析到抖音可用清晰度流',
    };
  }

  const selectedKey =
    req.qualityId && allKeys.includes(req.qualityId)
      ? req.qualityId
      : req.autoHighestQuality !== false
        ? allKeys[0]
        : (allKeys[1] ?? allKeys[0]);

  const rawFlvMain = flvMainMap.get(selectedKey);
  const rawFlvBackup = flvBackupMap.get(selectedKey);
  const rawHlsMain = hlsMainMap.get(selectedKey);
  const rawHlsBackup = hlsBackupMap.get(selectedKey);
  const hasAnyHls = Boolean(rawHlsMain || rawHlsBackup);
  const forceHlsForHevc =
    !supportsHevc && !supportsAv1 && nonAvcOnlySet.has(selectedKey) && hasAnyHls;
  const hasAnyFlv = Boolean(rawFlvMain || rawFlvBackup) && !forceHlsForHevc;
  const preferBackupHls = req.lineId === 'hls-backup' && Boolean(rawHlsBackup);
  // Only honor `hls` line preference when the chosen tier actually provides an HLS URL (`hasAnyHls`),
  // preventing stale `lineId='hls'` from blanking out an FLV-only tier!
  const preferHls =
    hasAnyHls && (req.lineId === 'hls' || preferBackupHls || forceHlsForHevc || !hasAnyFlv);
  const preferBackupFlv = req.lineId === 'flv-backup' && Boolean(rawFlvBackup);

  const selectedFlv = preferHls
    ? undefined
    : preferBackupFlv
      ? rawFlvBackup
      : rawFlvMain || rawFlvBackup;
  const selectedHls = preferBackupHls ? rawHlsBackup : rawHlsMain || rawHlsBackup;

  if (!selectedFlv && !selectedHls) {
    return {
      ok: false,
      platform: 'douyin',
      roomId: req.roomId,
      status: 'error',
      title,
      anchorName,
      category,
      referer: 'https://live.douyin.com/',
      qualities: [],
      lines: [],
      error: '当前清晰度暂无兼容直连流地址',
    };
  }

  // Provide a confirmed H.264 FLV fallback whenever the chosen primary stream (FLV or HLS) uses HEVC/AV1
  const flvCodec = selectedFlv ? codecByUrl.get(selectedFlv) : undefined;
  const hlsCodec = selectedHls ? codecByUrl.get(selectedHls) : undefined;
  const primaryCodec = selectedFlv ? flvCodec : hlsCodec;
  const activeStreamNonAvc = primaryCodec === 'hevc' || primaryCodec === 'av1';

  let flvFallbackUrl: string | undefined;
  let flvFallbackQualityId: string | undefined;
  if (activeStreamNonAvc) {
    const sameTierAvc = confirmedAvcFlvMap.get(selectedKey);
    if (sameTierAvc && sameTierAvc !== selectedFlv) {
      flvFallbackUrl = sameTierAvc;
    } else {
      for (const k of allKeys) {
        const cand = confirmedAvcFlvMap.get(k);
        if (cand && cand !== selectedFlv) {
          flvFallbackUrl = cand;
          if (k !== selectedKey) flvFallbackQualityId = k;
          break;
        }
      }
    }
  }

  const qualities: StreamOptionItem[] = allKeys.map((k) => ({
    id: k,
    label: labelMap.get(k) || DOUYIN_QUALITY_LABELS[k] || k,
    active: k === selectedKey,
  }));

  const lines: StreamOptionItem[] = [];
  if (rawFlvMain && !forceHlsForHevc) {
    lines.push({ id: 'flv', label: '极速 FLV 主线', active: !preferHls && !preferBackupFlv });
  }
  if (rawFlvBackup && !forceHlsForHevc) {
    lines.push({ id: 'flv-backup', label: '极速 FLV 备线', active: !preferHls && preferBackupFlv });
  }
  if (rawHlsMain) {
    lines.push({
      id: 'hls',
      label: rawHlsBackup ? '稳定 HLS 主线' : forceHlsForHevc ? 'HEVC HLS' : '稳定 HLS',
      active: (preferHls || !selectedFlv) && !preferBackupHls,
    });
  }
  if (rawHlsBackup) {
    lines.push({
      id: 'hls-backup',
      label: '稳定 HLS 备线',
      active: preferBackupHls || (!selectedFlv && !rawHlsMain),
    });
  }

  return {
    ok: true,
    platform: 'douyin',
    roomId: req.roomId,
    status: 'live',
    title,
    anchorName,
    category,
    flvUrl: selectedFlv,
    flvCodec,
    ...(flvFallbackUrl ? { flvFallbackUrl } : {}),
    ...(flvFallbackQualityId ? { flvFallbackQualityId } : {}),
    hlsUrl: selectedHls,
    hlsCodec,
    referer: 'https://live.douyin.com/',
    qualities,
    lines,
  };
}

// ==================== 5. Xiaohongshu (小红书直播) ====================
const XHS_APP_UA =
  'ios/7.830 (ios 17.0; ; iPhone 15 (A2846/A3089/A3090/A3092))';
const XHS_APP_REFERER = 'https://app.xhs.cn/';
const XHS_PROCESS_SID = `session.${Date.now()}${crypto.randomInt(100_000_000, 999_999_999)}`;

const XHS_QUALITY_RANK: Record<string, number> = {
  ORIGIN: 500,
  OD: 500,
  UHD: 450,
  HD: 400,
  SD: 250,
  LD: 150,
};

const XHS_QUALITY_LABELS: Record<string, string> = {
  ORIGIN: '原画',
  OD: '原画',
  UHD: '蓝光',
  HD: '原画',
  SD: '高清',
  LD: '标清',
};

interface XiaohongshuPullStreamItem {
  master_url?: string;
  backup_urls?: string[];
  quality_type?: string;
  quality_type_name?: string;
}

interface XiaohongshuSsrResult {
  kind: 'live' | 'replay' | 'offline' | 'rate_limited' | 'error';
  roomId: string;
  confirmedEnded?: true;
  hostId?: string;
  anchorName?: string;
  avatarUrl?: string;
  coverUrl?: string;
  title?: string;
  h264Streams: XiaohongshuPullStreamItem[];
  deeplinkFlvUrl?: string;
  error?: string;
}

const xhsInFlightRequests = new Map<string, Promise<XiaohongshuSsrResult>>();
const xhsShortMetaCache = new Map<string, { data: XiaohongshuSsrResult; expiresAt: number }>();
const xhsEndedRoomCache = new Map<
  string,
  { roomKey: string; data: XiaohongshuSsrResult; recordedAt: number }
>();
const xhsActiveRooms = new Map<string, {
  requests: number;
  liveGeneration: number;
  latestRequest: Map<string, number>;
}>();
let nextXhsRequest = 0;
const xhsRateLimits = new Map<string, number>();

async function fetchTextWithBodyTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 7500,
  maxBytes = 1_500_000
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFromPlatform(url, { ...init, signal: controller.signal });
    const status = resp.status;
    if (!resp.body) {
      const text = await resp.text();
      return { status, text: text.slice(0, maxBytes) };
    }
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('SSR 响应体积超出安全上限');
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { status, text: new TextDecoder('utf-8').decode(merged) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Safely extract and JSON-parse `window.__INITIAL_STATE__ = { ... }` without executing remote JS.
 * Replaces unquoted JS `undefined` / `NaN` / `Infinity` tokens outside string literals with `null`.
 */
export function parseXiaohongshuInitialState(html: string): Record<string, unknown> | null {
  const markerMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*\{/);
  if (!markerMatch || typeof markerMatch.index !== 'number') return null;

  const braceStart = html.indexOf('{', markerMatch.index);
  if (braceStart === -1) return null;

  const out: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let i = braceStart;
  const len = html.length;

  const isIdentChar = (ch: string | undefined): boolean =>
    Boolean(ch && /[A-Za-z0-9_$]/.test(ch));

  while (i < len) {
    const ch = html[i];
    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '{') {
      depth += 1;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '}') {
      depth -= 1;
      out.push(ch);
      i += 1;
      if (depth === 0) break;
      continue;
    }

    if (
      (ch === '-' || ch === '+') &&
      !isIdentChar(html[i - 1])
    ) {
      let k = i + 1;
      while (k < len && (html[k] === ' ' || html[k] === '\t')) k += 1;
      if (html.startsWith('Infinity', k) && !isIdentChar(html[k + 8])) {
        out.push('null');
        i = k + 8;
        continue;
      }
      if (html.startsWith('NaN', k) && !isIdentChar(html[k + 3])) {
        out.push('null');
        i = k + 3;
        continue;
      }
    }

    if (
      (ch === 'u' || ch === 'N' || ch === 'I') &&
      !isIdentChar(html[i - 1])
    ) {
      if (html.startsWith('undefined', i) && !isIdentChar(html[i + 9])) {
        out.push('null');
        i += 9;
        continue;
      }
      if (html.startsWith('NaN', i) && !isIdentChar(html[i + 3])) {
        out.push('null');
        i += 3;
        continue;
      }
      if (html.startsWith('Infinity', i) && !isIdentChar(html[i + 8])) {
        out.push('null');
        i += 8;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  if (depth !== 0) return null;
  try {
    const parsed = JSON.parse(out.join('')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeXiaohongshuCdnUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'xhscdn.com' && !host.endsWith('.xhscdn.com')) return null;
    parsed.protocol = 'https:';
    return parsed.toString();
  } catch {
    return null;
  }
}

function classifyXhsLineFromUrl(urlStr: string): { id: string; label: string; rank: number } {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (host.includes('-bak-hw')) return { id: 'bak-hw', label: '华为备线', rank: 30 };
    if (host.includes('-hw')) return { id: 'hw', label: '华为线路', rank: 10 };
    if (host.includes('-tx')) return { id: 'tx', label: '腾讯线路', rank: 15 };
    if (host.includes('-ali')) return { id: 'ali', label: '阿里线路', rank: 18 };
    if (host.startsWith('live-source-play.')) return { id: 'main', label: '主线路', rank: 20 };
    const prefix = host.split('.')[0] || 'cdn';
    return { id: prefix, label: '备用线路', rank: 40 };
  } catch {
    return { id: 'main', label: '默认线路', rank: 20 };
  }
}

function isXiaohongshuHevcStreamPath(pathname: string): boolean {
  return /_hcv\d+\.(?:flv|m3u8)$/i.test(pathname);
}

function isXhsReplayTitle(title?: string): boolean {
  if (!title) return false;
  return /(?:【\s*(?:重播|回放)\s*】|^[\s[]*(?:重播|回放)[\]:：\s]|直播回放)/.test(title);
}

async function fetchXiaohongshuRoomMetaRaw(
  roomId: string,
  pageUrl: string
): Promise<XiaohongshuSsrResult> {
  const cleanId = roomId.trim();
  if (!isValidXiaohongshuRoomId(cleanId)) {
    return {
      kind: 'error',
      roomId: cleanId,
      h264Streams: [],
      error: '无效的小红书房间号',
    };
  }

  const now = Date.now();
  if (now < (xhsRateLimits.get(transportKey()) ?? 0)) {
    return {
      kind: 'rate_limited',
      roomId: cleanId,
      h264Streams: [],
      error: '小红书接口请求过于频繁，请稍后重试或切网页模式观看',
    };
  }

  let respStatus = 0;
  let html = '';
  try {
    const fetched = await fetchTextWithBodyTimeout(
      pageUrl,
      {
        redirect: 'follow',
        headers: {
          'User-Agent': XHS_APP_UA,
          'xy-common-params': `platform=iOS&sid=${XHS_PROCESS_SID}`,
          Referer: XHS_APP_REFERER,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
      },
      7500
    );
    respStatus = fetched.status;
    html = fetched.text;
  } catch (err) {
    return {
      kind: 'error',
      roomId: cleanId,
      h264Streams: [],
      error: err instanceof Error ? err.message : '小红书直播间连接超时',
    };
  }

  if (respStatus === 429 || respStatus === 461) {
    xhsRateLimits.set(transportKey(), Date.now() + 30_000);
    return {
      kind: 'rate_limited',
      roomId: cleanId,
      h264Streams: [],
      error: `小红书触发频控保护 (HTTP ${respStatus})，可切换网页模式观看`,
    };
  }

  if (respStatus === 404 || respStatus === 410) {
    return { kind: 'offline', roomId: cleanId, h264Streams: [] };
  }

  if (respStatus < 200 || respStatus >= 300) {
    return {
      kind: 'error',
      roomId: cleanId,
      h264Streams: [],
      error: `小红书直播页返回异常状态 (HTTP ${respStatus})`,
    };
  }

  const state = parseXiaohongshuInitialState(html);
  const liveStream =
    state && typeof state.liveStream === 'object' && state.liveStream
      ? (state.liveStream as Record<string, unknown>)
      : null;
  if (!liveStream) {
    return {
      kind: 'error',
      roomId: cleanId,
      h264Streams: [],
      error: '未能解析小红书直播间状态，页面可能触发校验，请尝试切换网页模式',
    };
  }

  const liveStatus = String(liveStream.liveStatus || '').toLowerCase();
  const roomData =
    typeof liveStream.roomData === 'object' && liveStream.roomData
      ? (liveStream.roomData as Record<string, unknown>)
      : {};
  const roomInfo =
    typeof roomData.roomInfo === 'object' && roomData.roomInfo
      ? (roomData.roomInfo as Record<string, unknown>)
      : {};
  const hostInfo =
    typeof roomData.hostInfo === 'object' && roomData.hostInfo
      ? (roomData.hostInfo as Record<string, unknown>)
      : {};

  const title =
    typeof roomInfo.roomTitle === 'string' && roomInfo.roomTitle.trim()
      ? roomInfo.roomTitle.trim()
      : undefined;
  const deeplink = typeof roomInfo.deeplink === 'string' ? roomInfo.deeplink : '';

  let deeplinkNick = '';
  let deeplinkHostId: string | undefined;
  let deeplinkAvatarUrl: string | undefined;
  let deeplinkFlvUrl: string | undefined;
  if (deeplink) {
    try {
      const dlUrl = new URL(deeplink);
      deeplinkNick = (dlUrl.searchParams.get('host_nickname') || '').trim();
      deeplinkHostId = sanitizeXiaohongshuHostId(dlUrl.searchParams.get('host_id'));
      const rawDlAvatar = normalizeXiaohongshuCdnUrl(dlUrl.searchParams.get('host_avatar'));
      if (rawDlAvatar) deeplinkAvatarUrl = rawDlAvatar;
      const rawDlFlv = normalizeXiaohongshuCdnUrl(dlUrl.searchParams.get('flvUrl'));
      if (rawDlFlv) deeplinkFlvUrl = rawDlFlv;
    } catch {
      // Ignore malformed deeplink
    }
  }

  const hostId =
    deeplinkHostId ||
    sanitizeXiaohongshuHostId(hostInfo.userId) ||
    sanitizeXiaohongshuHostId(roomInfo.hostId) ||
    sanitizeXiaohongshuHostId(liveStream.userId);
  const anchorName =
    (typeof hostInfo.nickName === 'string' && hostInfo.nickName.trim()) ||
    deeplinkNick ||
    undefined;
  const avatarUrl =
    normalizeXiaohongshuCdnUrl(hostInfo.avatar) ||
    deeplinkAvatarUrl ||
    undefined;
  const coverUrl = normalizeXiaohongshuCdnUrl(roomInfo.roomCover) || undefined;

  const numericRoomStatus =
    typeof roomInfo.status === 'number' ? roomInfo.status : undefined;

  if (
    liveStatus === 'end' ||
    liveStatus === 'ended' ||
    liveStatus === 'close' ||
    numericRoomStatus === 3 ||
    numericRoomStatus === 4
  ) {
    return {
      kind: 'offline',
      confirmedEnded: true,
      roomId: cleanId,
      hostId,
      anchorName,
      title,
      h264Streams: [],
    };
  }

  if (liveStatus !== 'success') {
    const errMsg =
      typeof liveStream.errorMessage === 'string' && liveStream.errorMessage.trim()
        ? liveStream.errorMessage.trim()
        : '';
    if (/结束|下播|关闭|不存在/.test(errMsg)) {
      return {
        kind: 'offline',
        confirmedEnded: true,
        roomId: cleanId,
        hostId,
        anchorName,
        title,
        h264Streams: [],
      };
    }
    return {
      kind: 'error',
      roomId: cleanId,
      hostId,
      anchorName,
      title,
      h264Streams: [],
      error: errMsg || `小红书直播状态异常 (${liveStatus || 'unknown'})`,
    };
  }

  let h264Streams: XiaohongshuPullStreamItem[] = [];
  const rawPullConfig = roomInfo.pullConfig;
  if (typeof rawPullConfig === 'string' && rawPullConfig.trim()) {
    try {
      const parsedCfg = JSON.parse(rawPullConfig) as { h264?: unknown };
      if (Array.isArray(parsedCfg?.h264)) {
        h264Streams = parsedCfg.h264.filter(
          (s): s is XiaohongshuPullStreamItem => Boolean(s && typeof s === 'object')
        );
      }
    } catch {
      // Ignore malformed pullConfig JSON
    }
  } else if (rawPullConfig && typeof rawPullConfig === 'object') {
    const cfgObj = rawPullConfig as { h264?: unknown };
    if (Array.isArray(cfgObj.h264)) {
      h264Streams = cfgObj.h264.filter(
        (s): s is XiaohongshuPullStreamItem => Boolean(s && typeof s === 'object')
      );
    }
  }

  const kind = isXhsReplayTitle(title) ? 'replay' : 'live';
  return {
    kind,
    roomId: cleanId,
    hostId,
    anchorName,
    avatarUrl,
    coverUrl,
    title,
    h264Streams,
    deeplinkFlvUrl,
  };
}

async function fetchXiaohongshuRoomMeta(
  roomId: string,
  options: { allowEndedFastPath?: boolean; roomUrl?: string; targetVersion?: number; freshDirect?: boolean } = {}
): Promise<XiaohongshuSsrResult> {
  const signal = extractorTransport.getStore()?.signal;
  signal?.throwIfAborted();
  const cleanId = roomId.trim();
  const now = Date.now();
  const pageUrl = sanitizeXiaohongshuLiveRoomUrl(options.roomUrl, cleanId);
  const pageUrlHash = crypto.createHash('sha256').update(pageUrl).digest('hex');
  const roomKey = JSON.stringify([cleanId, pageUrlHash]);
  const cacheKey = transportKey(JSON.stringify([roomKey, options.targetVersion]));

  if (options.allowEndedFastPath) {
    const ended = xhsEndedRoomCache.get(cacheKey);
    if (ended && now - ended.recordedAt < 6 * 60 * 60 * 1000) return ended.data;
  }

  const cached = options.freshDirect ? undefined : xhsShortMetaCache.get(cacheKey);
  if (cached && now < cached.expiresAt) return cached.data;

  // 有独立取消期限的调用各自持有请求，不共享其他调用的中止信号。
  const canShare = !signal && !options.freshDirect;
  const inflight = canShare ? xhsInFlightRequests.get(cacheKey) : undefined;
  if (inflight) return inflight;

  const activeRoom = xhsActiveRooms.get(roomKey) ?? { requests: 0, liveGeneration: 0, latestRequest: new Map() };
  xhsActiveRooms.set(roomKey, activeRoom);
  activeRoom.requests += 1;
  const request = ++nextXhsRequest;
  activeRoom.latestRequest.set(cacheKey, request);
  const generation = activeRoom.liveGeneration;
  const task = fetchXiaohongshuRoomMetaRaw(cleanId, pageUrl)
    .then((res) => {
      signal?.throwIfAborted();
      if (activeRoom.latestRequest.get(cacheKey) !== request) return res;
      if (res.kind === 'live' || res.kind === 'replay') {
        activeRoom.liveGeneration += 1;
        for (const [key, entry] of xhsEndedRoomCache) {
          if (entry.roomKey === roomKey) xhsEndedRoomCache.delete(key);
        }
        if (xhsShortMetaCache.size >= 200 && !xhsShortMetaCache.has(cacheKey)) {
          const oldest = xhsShortMetaCache.keys().next().value;
          if (oldest) xhsShortMetaCache.delete(oldest);
        }
        xhsShortMetaCache.set(cacheKey, { data: res, expiresAt: Date.now() + 6_000 });
      } else if (res.kind === 'offline' && res.confirmedEnded && generation === activeRoom.liveGeneration) {
        if (xhsEndedRoomCache.size >= 500 && !xhsEndedRoomCache.has(cacheKey)) {
          const oldest = xhsEndedRoomCache.keys().next().value;
          if (oldest) xhsEndedRoomCache.delete(oldest);
        }
        xhsEndedRoomCache.set(cacheKey, { roomKey, data: res, recordedAt: Date.now() });
      }
      return res;
    })
    .finally(() => {
      if (xhsInFlightRequests.get(cacheKey) === task) xhsInFlightRequests.delete(cacheKey);
      activeRoom.requests -= 1;
      if (!activeRoom.requests && xhsActiveRooms.get(roomKey) === activeRoom) xhsActiveRooms.delete(roomKey);
    });

  if (canShare) xhsInFlightRequests.set(cacheKey, task);
  return task;
}

export function enrichXiaohongshuRoomMeta(
  roomId: string, roomUrl?: string, options: StreamTransportOptions = {}
) {
  return withTransport(options, () => enrichXiaohongshuRoomMetaInternal(roomId, roomUrl));
}

async function enrichXiaohongshuRoomMetaInternal(
  roomId: string,
  roomUrl?: string
): Promise<{
  hostId?: string;
  anchorName?: string;
  title?: string;
  status?: 'live' | 'replay' | 'offline';
} | null> {
  if (!normalizeLiveTarget('xiaohongshu', roomId) || !isValidXiaohongshuRoomId(roomId)) return null;
  const meta = await fetchXiaohongshuRoomMeta(roomId, { roomUrl }).catch(() => null);
  if (!meta) return null;
  const status =
    meta.kind === 'live' || meta.kind === 'replay' || meta.kind === 'offline'
      ? meta.kind
      : undefined;
  return {
    hostId: meta.hostId,
    anchorName: meta.anchorName,
    title: meta.title,
    status,
  };
}

async function probeXiaohongshuDirectFlv(
  flvUrl: string,
  probeSafety?: { enforcePublic?: boolean; allowLoopbackForTest?: boolean }
): Promise<boolean> {
  if (extractorTransport.getStore()) {
    try {
      const response = await fetchFromPlatform(flvUrl, {
        headers: { Range: 'bytes=0-2', Referer: 'https://www.xiaohongshu.com/', 'User-Agent': DESKTOP_UA },
      }, { stopAfterBytes: 3, timeoutMs: 3500 });
      if (!response.ok) return false;
      const signature = new Uint8Array(await response.arrayBuffer());
      return signature[0] === 0x46 && signature[1] === 0x4c && signature[2] === 0x56;
    } catch {
      return false;
    }
  }
  if (probeSafety?.enforcePublic) {
    try {
      const res = await probeVerifiedPublicUrl(flvUrl, {
        referer: 'https://www.xiaohongshu.com/',
        userAgent: DESKTOP_UA,
        readFirstBytes: 3,
        timeoutMs: 3500,
        allowLoopbackForTest: probeSafety.allowLoopbackForTest,
      });
      if (!res.ok || res.status !== 200) return false;
      if (res.headBytes.byteLength >= 3) {
        return res.headBytes[0] === 0x46 && res.headBytes[1] === 0x4c && res.headBytes[2] === 0x56;
      }
      return res.contentType.includes('flv') || res.contentType.includes('octet-stream');
    } catch {
      return false;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const resp = await fetch(flvUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://www.xiaohongshu.com/',
      },
    });
    if (resp.status !== 200) {
      await resp.body?.cancel().catch(() => {});
      return false;
    }
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (!resp.body) {
      return ct.includes('flv') || ct.includes('octet-stream');
    }
    const reader = resp.body.getReader();
    const { value } = await reader.read();
    await reader.cancel().catch(() => {});
    if (!value || value.byteLength < 3) return false;
    return value[0] === 0x46 && value[1] === 0x4c && value[2] === 0x56;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function extractXiaohongshu(req: DirectStreamRequest): Promise<DirectStreamResult> {
  const cleanId = req.roomId.trim();
  const XHS_WEB_REFERER = 'https://www.xiaohongshu.com/';
  if (!cleanId || cleanId === 'home' || !isValidXiaohongshuRoomId(cleanId)) {
    return {
      ok: false,
      platform: 'xiaohongshu',
      roomId: req.roomId,
      status: 'error',
      referer: XHS_WEB_REFERER,
      qualities: [],
      lines: [],
      error: '无效的小红书直播房间号',
    };
  }

  const meta = await fetchXiaohongshuRoomMeta(cleanId, {
    roomUrl: req.roomUrl,
    freshDirect: Boolean(req.roomUrl),
  });

  if (meta.kind === 'offline') {
    return {
      ok: false,
      platform: 'xiaohongshu',
      roomId: cleanId,
      hostId: meta.hostId,
      status: 'offline',
      title: meta.title,
      anchorName: meta.anchorName,
      avatarUrl: meta.avatarUrl,
      coverUrl: meta.coverUrl,
      referer: XHS_WEB_REFERER,
      qualities: [],
      lines: [],
      error: '当前小红书直播场次已结束（主播下次开播后粘贴新链接即可自动续接）',
    };
  }

  interface XhsQualityBucket {
    id: string;
    label: string;
    rank: number;
    flvByLine: Map<string, { id: string; label: string; rank: number; url: string }>;
    hlsUrls: string[];
  }

  const supportsFlv = req.supportedContainers?.flv !== false;
  const supportsHls = req.supportedContainers?.hls !== false;
  let usedProbedFlv = false;
  const buckets = new Map<string, XhsQualityBucket>();

  const ensureBucket = (rawQType?: string, rawQName?: string): XhsQualityBucket => {
    const qKey = (rawQType || 'HD').trim().toUpperCase() || 'HD';
    const existing = buckets.get(qKey);
    if (existing) return existing;
    const label =
      (rawQName && rawQName.trim()) ||
      XHS_QUALITY_LABELS[qKey] ||
      qKey;
    const rank = XHS_QUALITY_RANK[qKey] ?? 300;
    const created: XhsQualityBucket = {
      id: qKey,
      label,
      rank,
      flvByLine: new Map(),
      hlsUrls: [],
    };
    buckets.set(qKey, created);
    return created;
  };

  for (const item of meta.h264Streams) {
    const candidates = [
      item.master_url,
      ...(Array.isArray(item.backup_urls) ? item.backup_urls : []),
    ];
    for (const rawCandidate of candidates) {
      const normalized = normalizeXiaohongshuCdnUrl(rawCandidate);
      if (!normalized) continue;
      let pathname = '';
      try {
        pathname = new URL(normalized).pathname.toLowerCase();
      } catch {
        continue;
      }
      const isFlv = supportsFlv && pathname.endsWith('.flv');
      const isHls = supportsHls && pathname.endsWith('.m3u8');
      if ((!isFlv && !isHls) || isXiaohongshuHevcStreamPath(pathname)) continue;

      const bucket = ensureBucket(item.quality_type, item.quality_type_name);
      if (isFlv) {
        const lineMeta = classifyXhsLineFromUrl(normalized);
        let lineId = lineMeta.id;
        let suffix = 2;
        while (bucket.flvByLine.has(lineId) && bucket.flvByLine.get(lineId)?.url !== normalized) {
          lineId = `${lineMeta.id}-${suffix++}`;
        }
        if (!bucket.flvByLine.has(lineId)) {
          bucket.flvByLine.set(lineId, {
            id: lineId,
            label: suffix > 2 ? `${lineMeta.label} ${suffix - 1}` : lineMeta.label,
            rank: lineMeta.rank + (suffix - 2),
            url: normalized,
          });
        }
      } else if (isHls) {
        if (!bucket.hlsUrls.includes(normalized)) {
          bucket.hlsUrls.push(normalized);
        }
      }
    }
  }

  if (supportsFlv && buckets.size === 0 && (meta.kind === 'live' || meta.kind === 'replay')) {
    const fallbackCandidates = [
      meta.deeplinkFlvUrl,
      `https://live-source-play.xhscdn.com/live/${cleanId}.flv`,
      `https://live-source-play-hw.xhscdn.com/live/${cleanId}.flv`,
    ]
      .map((u) => normalizeXiaohongshuCdnUrl(u))
      .filter((u): u is string => {
        if (!u) return false;
        try {
          const p = new URL(u).pathname.toLowerCase();
          return p.endsWith('.flv') && !isXiaohongshuHevcStreamPath(p);
        } catch {
          return false;
        }
      });

    for (const candidate of new Set(fallbackCandidates)) {
      if (
        await probeXiaohongshuDirectFlv(candidate, {
          enforcePublic: req.enforcePublicStreamProbe,
          allowLoopbackForTest: req.allowLoopbackProbeForTest,
        })
      ) {
        usedProbedFlv = true;
        const bucket = ensureBucket('HD', '原画');
        const lineMeta = classifyXhsLineFromUrl(candidate);
        bucket.flvByLine.set(lineMeta.id, { ...lineMeta, url: candidate });
        break;
      }
    }
  }

  const playableBuckets = Array.from(buckets.values())
    .filter((b) => b.flvByLine.size > 0 || b.hlsUrls.length > 0)
    .sort((a, b) => b.rank - a.rank);

  if (playableBuckets.length === 0) {
    return {
      ok: false,
      platform: 'xiaohongshu',
      roomId: cleanId,
      hostId: meta.hostId,
      status: 'error',
      title: meta.title,
      anchorName: meta.anchorName,
      avatarUrl: meta.avatarUrl,
      coverUrl: meta.coverUrl,
      referer: XHS_WEB_REFERER,
      qualities: [],
      lines: [],
      error:
        meta.error ||
        (meta.kind === 'live' || meta.kind === 'replay'
          ? '直播间已开播，但暂未获取到可用直连流，请切换网页模式观看'
          : '无法获取小红书直播流，请稍后重试或切换网页模式'),
    };
  }

  const orderedBuckets = playableBuckets;
  const defaultBucket =
    req.autoHighestQuality === false && orderedBuckets.length > 1
      ? orderedBuckets[1]
      : orderedBuckets[0];
  const activeBucket =
    (req.qualityId ? orderedBuckets.find((b) => b.id === req.qualityId) : undefined) ||
    defaultBucket;

  const orderedFlvLines = Array.from(activeBucket.flvByLine.values()).sort(
    (a, b) => a.rank - b.rank
  );
  const primaryHls = activeBucket.hlsUrls[0];

  const preferHlsOnly = req.lineId === 'hls' && Boolean(primaryHls);
  const activeFlvLine =
    !preferHlsOnly && orderedFlvLines.length > 0
      ? orderedFlvLines.find((l) => l.id === req.lineId) || orderedFlvLines[0]
      : undefined;

  const selectedFlv = preferHlsOnly ? undefined : activeFlvLine?.url;
  const selectedHls = primaryHls;

  if (!selectedFlv && !selectedHls) {
    return {
      ok: false,
      platform: 'xiaohongshu',
      roomId: cleanId,
      hostId: meta.hostId,
      status: 'error',
      title: meta.title,
      anchorName: meta.anchorName,
      avatarUrl: meta.avatarUrl,
      coverUrl: meta.coverUrl,
      referer: XHS_WEB_REFERER,
      qualities: [],
      lines: [],
      error: '未找到可用的小红书 FLV / HLS 播放地址',
    };
  }

  const qualities: StreamOptionItem[] = orderedBuckets.map((b) => ({
    id: b.id,
    label: b.label,
    active: b.id === activeBucket.id,
  }));

  const lines: StreamOptionItem[] = orderedFlvLines.map((l) => ({
    id: l.id,
    label: l.label,
    active: !preferHlsOnly && activeFlvLine?.id === l.id,
  }));

  if (primaryHls) {
    lines.push({
      id: 'hls',
      label: 'HLS 兼容线路',
      active: preferHlsOnly || !activeFlvLine,
    });
  }

  return {
    ok: true,
    platform: 'xiaohongshu',
    roomId: cleanId,
    hostId: meta.hostId,
    status: 'live',
    title: meta.title,
    anchorName: meta.anchorName,
    avatarUrl: meta.avatarUrl,
    coverUrl: meta.coverUrl,
    flvUrl: selectedFlv,
    flvCodec: selectedFlv && !usedProbedFlv ? 'avc' : undefined,
    hlsUrl: selectedHls,
    hlsCodec: selectedHls ? 'avc' : undefined,
    referer: XHS_WEB_REFERER,
    qualities,
    lines,
  };
}

function directStreamCodec(value?: string): DirectStreamCodec | undefined {
  return value === 'avc' || value === 'hevc' || value === 'av1' ? value : undefined;
}

export function resolveDirectStream(
  req: DirectStreamRequest, liveSession: Session, options: StreamTransportOptions = {}
): Promise<DirectStreamResult> {
  return withTransport(options, () => resolveDirectStreamInternal(req, liveSession));
}

async function resolveDirectStreamInternal(
  req: DirectStreamRequest, liveSession: Session
): Promise<DirectStreamResult> {
  const defaultReferers: Record<PlatformId, string> = {
    huya: 'https://www.huya.com/',
    douyu: 'https://www.douyu.com/',
    bilibili: 'https://live.bilibili.com/',
    douyin: 'https://live.douyin.com/',
    xiaohongshu: 'https://www.xiaohongshu.com/',
  };

  try {
    const target = normalizeLiveTarget(req.platform, req.roomId);
    if (extractorTransport.getStore()) {
      if (!target) throw new Error('请选择有效的直播间');
      req = { ...req, ...target };
    }
    const { lineId, supportedContainers } = req;
    if (lineId && supportedContainers &&
        ((!supportedContainers.hls && /^hls(?:-|$)/i.test(lineId)) ||
         (!supportedContainers.flv && /^flv(?:-|$)/i.test(lineId)))) {
      req = { ...req, lineId: undefined };
    }
    let result: DirectStreamResult;
    switch (req.platform) {
      case 'huya':
        result = await extractHuya(req, liveSession);
        break;
      case 'bilibili':
        result = await extractBilibili(req, liveSession);
        break;
      case 'douyu':
        result = await extractDouyu(req, liveSession);
        break;
      case 'douyin':
        result = await extractDouyin(req);
        break;
      case 'xiaohongshu':
        result = await extractXiaohongshu(req);
        break;
      default:
        result = {
          ok: false,
          platform: req.platform,
          roomId: req.roomId,
          status: 'error',
          referer: defaultReferers[req.platform] || '',
          qualities: [],
          lines: [],
          error: '暂不支持该平台直连抓流',
        };
        break;
    }
    if (result.ok) {
      const activeQ = result.qualities.find((q) => q.active)?.label || '默认';
      const activeL = result.lines.find((l) => l.active)?.label || '默认';
      recordDiagnostic(
        'info',
        'stream',
        `[${req.platform}#${req.roomId}] 抓流成功（画质:${activeQ} / 线路:${activeL}）`
      );
    } else if (result.status === 'error') {
      recordDiagnostic(
        'warn',
        'stream',
        `[${req.platform}#${req.roomId}] 抓流失败：${result.error || '未知原因'}`
      );
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '抓流请求超时或网络异常';
    recordDiagnostic('error', 'stream', `[${req.platform}#${req.roomId}] 抓流异常：${msg}`);
    return {
      ok: false,
      platform: req.platform,
      roomId: req.roomId,
      status: 'error',
      referer: defaultReferers[req.platform] || '',
      qualities: [],
      lines: [],
      error: msg,
    };
  }
}

type VersionedStatusCheckItem = LiveStatusCheckItem & { targetVersion?: number };

async function checkSingleLiveStatus(item: VersionedStatusCheckItem): Promise<LiveRoomStatus> {
  const checkedAt = Date.now();
  try {
    switch (item.platform) {
      case 'huya': {
        const numericRid = await resolveHuyaNumericRid(item.roomId);
        const resp = await fetchWithTimeout(
          `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(numericRid)}`,
          {
            headers: {
              'User-Agent': MOBILE_UA,
              Referer: 'https://m.huya.com/',
            },
          },
          8500
        );
        const json = (await resp.json()) as {
          data?: {
            liveStatus?: string;
            realLiveStatus?: string;
            profileInfo?: { nick?: string };
            liveData?: { introduction?: string; nick?: string; gameFullName?: string };
          };
        };
        const d = json?.data;
        if (!d) return { status: 'unknown', roomId: item.roomId, checkedAt };
        const rawState = String(d.liveStatus || d.realLiveStatus || '').toUpperCase();
        const status =
          rawState === 'ON' ? 'live' : rawState === 'REPLAY' ? 'replay' : 'offline';
        return {
          status,
          roomId: item.roomId,
          anchorName: d.profileInfo?.nick || d.liveData?.nick,
          title: d.liveData?.introduction,
          category: d.liveData?.gameFullName?.trim() || undefined,
          checkedAt,
        };
      }

      case 'douyu': {
        const { room } = await resolveDouyuRealRidInternal(item.roomId);
        if (!room) return { status: 'unknown', roomId: item.roomId, checkedAt };
        const status =
          room.show_status === 1
            ? room.videoLoop === 1
              ? 'replay'
              : 'live'
            : 'offline';
        return {
          status,
          roomId: item.roomId,
          anchorName: room.nickname,
          title: room.room_name,
          category: (room.second_lvl_name || room.cate_name || '').trim() || undefined,
          checkedAt,
        };
      }

      case 'bilibili': {
        const resp = await fetchWithTimeout(
          `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(item.roomId)}`,
          {
            headers: {
              'User-Agent': DESKTOP_UA,
              Referer: `https://live.bilibili.com/${item.roomId}`,
            },
          },
          7000
        );
        const json = (await resp.json()) as {
          code?: number;
          data?: {
            uid?: number;
            live_status?: number;
            title?: string;
            area_name?: string;
            parent_area_name?: string;
            tags?: string;
          };
        };
        const info = json?.data;
        if (json?.code !== 0 || !info) return { status: 'unknown', roomId: item.roomId, checkedAt };
        const status =
          info.live_status === 1 ? 'live' : info.live_status === 2 ? 'replay' : 'offline';
        const anchorName = await getBilibiliAnchorName(info.uid);
        return {
          status,
          roomId: item.roomId,
          anchorName,
          title: info.title,
          category: resolveBilibiliCategory(info),
          checkedAt,
        };
      }

      case 'douyin': {
        if (!item.roomId || item.roomId === 'home' || !/^\d+$/.test(item.roomId)) {
          return { status: 'unknown', roomId: item.roomId, checkedAt };
        }

        const queryEnter = async (forceRefreshCookie: boolean) => {
          const cookieHeader = await getDouyinCookieHeader(forceRefreshCookie);
          const resp = await fetchWithTimeout(
            buildDouyinEnterUrl(item.roomId),
            {
              headers: {
                'User-Agent': DOUYIN_WEB_UA,
                Referer: `https://live.douyin.com/${item.roomId}`,
                Accept: 'application/json, text/plain, */*',
                Cookie: cookieHeader,
              },
            },
            5500
          );
          const text = await resp.text();
          if (!text.trim()) return null;
          return JSON.parse(text) as {
            data?: {
              partition_road_map?: {
                partition?: { title?: string };
                sub_partition?: { title?: string };
              };
              data?: Array<{
                status?: number;
                title?: string;
                owner?: { nickname?: string };
              }>;
              user?: { nickname?: string };
            };
          };
        };

        let parsed = await queryEnter(false).catch(() => null);
        if (!parsed) {
          parsed = await queryEnter(true).catch(() => null);
        }
        if (!parsed?.data) return { status: 'unknown', roomId: item.roomId, checkedAt };
        const room = parsed.data.data?.[0];
        const status = room?.status === 2 ? 'live' : 'offline';
        const category =
          (
            parsed.data.partition_road_map?.sub_partition?.title ||
            parsed.data.partition_road_map?.partition?.title ||
            ''
          ).trim() || undefined;
        return {
          status,
          roomId: item.roomId,
          anchorName: parsed.data.user?.nickname || room?.owner?.nickname,
          title: room?.title,
          category,
          checkedAt,
        };
      }

      case 'xiaohongshu': {
        if (!item.roomId || item.roomId === 'home' || !isValidXiaohongshuRoomId(item.roomId)) {
          return { status: 'unknown', roomId: item.roomId, checkedAt };
        }
        const meta = await fetchXiaohongshuRoomMeta(item.roomId, {
          allowEndedFastPath: true,
          roomUrl: item.roomUrl,
          targetVersion: item.targetVersion,
        });
        if (meta.kind === 'live' || meta.kind === 'replay') {
          return {
            status: meta.kind,
            roomId: item.roomId,
            hostId: meta.hostId,
            anchorName: meta.anchorName,
            title: meta.title,
            checkedAt,
          };
        }
        if (meta.kind === 'offline') {
          return {
            status: 'offline',
            roomId: item.roomId,
            hostId: meta.hostId,
            anchorName: meta.anchorName,
            title: meta.title,
            checkedAt,
          };
        }
        return {
          status: 'unknown',
          roomId: item.roomId,
          hostId: meta.hostId,
          anchorName: meta.anchorName,
          title: meta.title,
          checkedAt,
        };
      }

      default:
        return { status: 'unknown', roomId: item.roomId, checkedAt };
    }
  } catch {
    return { status: 'unknown', roomId: item.roomId, checkedAt };
  }
}

async function checkBilibiliStatusesBatch(
  items: VersionedStatusCheckItem[],
  results: Record<string, LiveRoomStatus>
): Promise<VersionedStatusCheckItem[]> {
  if (items.length <= 1) return items;
  const fallback: VersionedStatusCheckItem[] = [];
  const checkedAt = Date.now();

  for (let start = 0; start < items.length; start += 30) {
    const chunk = items.slice(start, start + 30);
    const validChunk = chunk.filter((i) => /^\d+$/.test(i.roomId.trim()));
    const invalidChunk = chunk.filter((i) => !/^\d+$/.test(i.roomId.trim()));
    fallback.push(...invalidChunk);
    if (validChunk.length === 0) continue;

    try {
      const qs = validChunk
        .map((i) => `room_ids=${encodeURIComponent(i.roomId.trim())}`)
        .join('&');
      const resp = await fetchWithTimeout(
        `https://api.live.bilibili.com/xlive/web-room/v1/index/getRoomBaseInfo?req_biz=web_room_componet&${qs}`,
        {
          headers: {
            'User-Agent': DESKTOP_UA,
            Referer: 'https://live.bilibili.com/',
          },
        },
        7000
      );
      const json = (await resp.json()) as {
        code?: number;
        data?: {
          by_room_ids?: Record<
            string,
            {
              room_id?: number;
              short_id?: number;
              uid?: number;
              live_status?: number;
              title?: string;
              uname?: string;
              area_name?: string;
              parent_area_name?: string;
              tags?: string;
            }
          >;
        };
      };
      const byRoomIds = json?.code === 0 ? json?.data?.by_room_ids : undefined;
      if (!byRoomIds || typeof byRoomIds !== 'object') {
        fallback.push(...validChunk);
        continue;
      }

      const byShortId = new Map<string, (typeof byRoomIds)[string]>();
      for (const info of Object.values(byRoomIds)) {
        if (info?.short_id) byShortId.set(String(info.short_id), info);
        if (info?.room_id) byShortId.set(String(info.room_id), info);
      }

      for (const item of validChunk) {
        const key = item.roomId.trim();
        const info = byRoomIds[key] || byShortId.get(key);
        if (!info) {
          fallback.push(item);
          continue;
        }
        if (info.uid && info.uname?.trim()) {
          bilibiliAnchorCache.set(transportKey(info.uid), info.uname.trim());
        }
        if (info.room_id) {
          bilibiliRealRidCache.set(transportKey(item.roomId), {
            realRid: String(info.room_id),
            uid: info.uid,
          });
        }
        const status =
          info.live_status === 1 ? 'live' : info.live_status === 2 ? 'replay' : 'offline';
        results[item.id] = {
          status,
          roomId: item.roomId,
          anchorName: info.uname?.trim() || undefined,
          title: info.title,
          category: resolveBilibiliCategory(info),
          checkedAt,
        };
      }
    } catch {
      fallback.push(...validChunk);
    }
  }

  return fallback;
}

export function checkLiveStatuses(
  items: VersionedStatusCheckItem[], options: StreamTransportOptions = {}
): Promise<Record<string, LiveRoomStatus>> {
  return withTransport(options, () => checkLiveStatusesInternal(items));
}

async function checkLiveStatusesInternal(
  items: VersionedStatusCheckItem[]
): Promise<Record<string, LiveRoomStatus>> {
  const results: Record<string, LiveRoomStatus> = Object.create(null);
  if (!Array.isArray(items) || items.length === 0) return { ...results };

  if (extractorTransport.getStore()) {
    items = items.flatMap((item) => {
      const target = normalizeLiveTarget(item.platform, item.roomId);
      return target ? [{ ...item, ...target }] : [];
    });
  }
  const biliItems = items.filter((i) => i.platform === 'bilibili');
  const otherItems = items.filter((i) => i.platform !== 'bilibili');

  // Batch-check Bilibili rooms in a single HTTP request (falls back per-room if any missed)
  // while warming anonymous Douyin ttwid in parallel if needed
  const [biliFallback] = await Promise.all([
    biliItems.length > 1 ? checkBilibiliStatusesBatch(biliItems, results) : Promise.resolve(biliItems),
    otherItems.some((i) => i.platform === 'douyin')
      ? getDouyinCookieHeader(false).catch(() => '')
      : Promise.resolve(''),
  ]);

  const remaining = [...otherItems, ...biliFallback];
  if (remaining.length === 0) return { ...results };

  const concurrency = 6;
  let cursor = 0;

  const worker = async () => {
    while (cursor < remaining.length) {
      const idx = cursor++;
      const item = remaining[idx];
      if (!item) break;
      results[item.id] = await checkSingleLiveStatus(item);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, remaining.length) }, () => worker())
  );
  return { ...results };
}
