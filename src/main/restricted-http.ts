import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { isLivePlatform } from '../shared/platforms';
import type { ChannelPlatform, PlatformId, ResolvedLiveInput } from '../shared/types';
import { isLoopbackIp, validatePublicDnsRecords, type LookupAll } from './cast-stream-proxy';

const LIVE_HOSTS = new Set([
  'huya.com', 'www.huya.com', 'm.huya.com', 'mp.huya.com',
  'douyu.com', 'www.douyu.com', 'm.douyu.com', 'c.douyu.com', 'v.douyu.com',
  'douyucdn.cn', 'wxshare.douyucdn.cn', 'open.douyucdn.cn', 'wxapp.douyucdn.cn',
  'playweb.douyucdn.cn',
  'b23.tv', 'bilibili.com', 'www.bilibili.com', 'm.bilibili.com',
  'live.bilibili.com', 'api.live.bilibili.com', 'api.bilibili.com',
  'douyin.com', 'v.douyin.com', 'live.douyin.com', 'www.douyin.com',
  'iesdouyin.com', 'www.iesdouyin.com', 'webcast.amemv.com',
  'xhslink.com', 'xiaohongshu.com', 'www.xiaohongshu.com', 'edith.xiaohongshu.com',
  'live-source-play.xhscdn.com', 'live-source-play-hw.xhscdn.com',
]);

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = ['cookie', 'cookie2', 'authorization', 'proxy-authorization', 'referer', 'xy-common-params'];
const DEFAULT_MAX_BYTES = 512 * 1024;

export interface RestrictedHttpOptions {
  deadlineAt?: number;
  timeoutMs?: number;
  maxBodyBytes?: number;
  stopAfterBytes?: number;
  lookupAllFn?: LookupAll;
  allowLoopbackForTest?: boolean;
}

export interface RestrictedHttpResult {
  response: Response;
  visitedUrls: string[];
  appSchemeTarget: URL | null;
}

export type RestrictedReadOptions = Pick<RestrictedHttpOptions, 'stopAfterBytes' | 'timeoutMs'>;
export type RestrictedFetcher = (url: string, init?: RequestInit, options?: RestrictedReadOptions) => Promise<Response>;

export function projectRestrictedLiveInputFailure(result: ResolvedLiveInput): ResolvedLiveInput {
  if (result.needsPlatform) {
    const roomId = result.roomId;
    return {
      ok: false,
      needsPlatform: true,
      ...(roomId && /^[a-zA-Z0-9_.-]{1,40}$/.test(roomId) && !/xsec_token/i.test(roomId) ? { roomId } : {}),
      reason: '请选择房间所属的直播平台',
    };
  }
  return { ok: false, needsPlatform: false, reason: '未能解析直播间，请粘贴直播间链接或输入房间号' };
}

export function normalizeLiveTarget(
  platform: ChannelPlatform | undefined, roomId: string | undefined
): { platform: PlatformId; roomId: string } | null {
  const clean = roomId?.trim();
  return platform && isLivePlatform(platform) && clean && clean.toLowerCase() !== 'home'
    ? { platform, roomId: clean }
    : null;
}

export function validateRestrictedLiveUrl(url: URL, allowLoopbackForTest = false): void {
  const testHost = allowLoopbackForTest && (url.hostname === 'localhost' || isLoopbackIp(url.hostname));
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password ||
      (!LIVE_HOSTS.has(url.hostname) && !testHost) || (url.port && !allowLoopbackForTest)) {
    throw new Error('直播请求目标不在允许范围内');
  }
}

function waitForDns<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

function openHop(
  url: URL,
  target: { address: string; family: 4 | 6 },
  headers: Headers,
  method: string,
  body: Buffer | undefined,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? https.request : http.request;
    const outboundHeaders: http.OutgoingHttpHeaders = {};
    headers.forEach((value, name) => { outboundHeaders[name] = value; });
    outboundHeaders.host = url.host;
    const options: https.RequestOptions & { autoSelectFamily: boolean } = {
      headers: outboundHeaders,
      method,
      agent: false,
      autoSelectFamily: false,
      servername: url.hostname,
      rejectUnauthorized: true,
      signal,
      lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
    };
    const req = request(url, options, resolve);
    req.once('error', reject);
    req.end(body);
  });
}

async function readBody(
  response: http.IncomingMessage, headers: Headers, maxBytes: number, signal: AbortSignal,
  stopAfterBytes?: number
): Promise<Uint8Array<ArrayBuffer>> {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  const decoder = encoding === 'gzip' ? createGunzip()
    : encoding === 'deflate' ? createInflate()
    : encoding === 'br' ? createBrotliDecompress()
    : undefined;
  const limitError = () => new Error('直播响应体积超出安全上限');
  const lengthExceeded = stopAfterBytes === undefined && Number(headers.get('content-length')) > maxBytes;
  if (lengthExceeded || (encoding && encoding !== 'identity' && !decoder)) {
    response.destroy();
    decoder?.destroy();
    throw lengthExceeded ? limitError() : new Error('不支持的直播响应压缩格式');
  }

  let wireBytes = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      wireBytes += chunk.length;
      callback(wireBytes > maxBytes ? limitError() : null, chunk);
    },
  });
  let size = 0;
  const chunks: Buffer[] = [];
  const prefixComplete = new Error('已读取所需响应前缀');
  const collector = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const content = stopAfterBytes === undefined ? chunk : chunk.subarray(0, stopAfterBytes - size);
      size += content.length;
      if (size > maxBytes) {
        callback(limitError());
        return;
      }
      chunks.push(content);
      callback(size === stopAfterBytes ? prefixComplete : undefined);
    },
  });
  try {
    await pipeline([response, limit, ...(decoder ? [decoder] : []), collector], { signal });
  } catch (error) {
    if (error !== prefixComplete) throw error;
  }
  if (decoder) headers.delete('content-encoding');
  if (decoder || stopAfterBytes !== undefined) headers.delete('content-length');
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

export async function requestRestrictedHttp(
  input: string,
  init: RequestInit = {},
  options: RestrictedHttpOptions = {}
): Promise<RestrictedHttpResult> {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(0, options.timeoutMs!) : 7500;
  const hardDeadline = Number.isFinite(options.deadlineAt) ? options.deadlineAt! : Infinity;
  const deadlineAt = Math.min(hardDeadline, Date.now() + timeoutMs);
  const controller = new AbortController();
  const timeoutError = new Error('直播请求超时');
  const timer = setTimeout(() => controller.abort(timeoutError), Math.max(0, deadlineAt - Date.now()));
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const checkDeadline = () => {
    if (Date.now() >= deadlineAt) controller.abort(timeoutError);
    signal.throwIfAborted();
  };
  const allowLoopback = options.allowLoopbackForTest === true;
  const lookupAll = options.lookupAllFn ?? ((host) => lookup(host, { all: true, verbatim: true }));
  const maxBytes = Number.isSafeInteger(options.maxBodyBytes) && options.maxBodyBytes! > 0
    ? options.maxBodyBytes! : DEFAULT_MAX_BYTES;
  const prefixBytes = options.stopAfterBytes;
  const stopAfterBytes = prefixBytes && Number.isSafeInteger(prefixBytes) && prefixBytes > 0
    ? Math.min(prefixBytes, maxBytes) : undefined;

  try {
    let url = new URL(input);
    url.hash = '';
    let method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    headers.delete('host');
    headers.set('accept-encoding', 'gzip, deflate, br');
    let body: Buffer | undefined;
    if (init.body != null) {
      if (typeof init.body !== 'string' && !(init.body instanceof URLSearchParams)) {
        throw new Error('不支持的直播请求正文格式');
      }
      body = Buffer.from(init.body.toString());
      headers.set('content-length', String(body.length));
    } else {
      headers.delete('content-length');
    }

    const visitedUrls: string[] = [];
    for (let hop = 0; hop <= 5; hop++) {
      checkDeadline();
      validateRestrictedLiveUrl(url, allowLoopback);
      const records = await waitForDns(lookupAll(url.hostname.replace(/^\[|\]$/g, '')), signal);
      checkDeadline();
      const target = validatePublicDnsRecords(url.hostname, records, allowLoopback);
      const upstream = await openHop(url, target, headers, method, body, signal);
      if (signal.aborted || Date.now() >= deadlineAt) upstream.destroy();
      checkDeadline();
      visitedUrls.push(url.href);
      const status = upstream.statusCode ?? 502;
      const replyHeaders = new Headers();
      for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
        replyHeaders.append(upstream.rawHeaders[i], upstream.rawHeaders[i + 1]);
      }
      const location = replyHeaders.get('location');
      if (REDIRECTS.has(status) && location && init.redirect !== 'manual') {
        upstream.destroy();
        if (init.redirect === 'error') throw new Error('直播请求发生重定向');
        const next = new URL(location, url);
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          return { response: new Response(null, { status, headers: replyHeaders }), visitedUrls, appSchemeTarget: next };
        }
        next.hash = '';
        if (hop === 5 || visitedUrls.includes(next.href)) throw new Error('直播链接跳转次数过多或形成循环');
        if ((status === 303 && method !== 'GET' && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          headers.delete('content-length');
          headers.delete('content-type');
        }
        if (next.origin !== url.origin) {
          if (body) throw new Error('直播请求正文不能跨源重定向');
          for (const header of SENSITIVE_HEADERS) headers.delete(header);
        }
        url = next;
        continue;
      }

      const hasBody = method !== 'HEAD' && !REDIRECTS.has(status) && ![204, 205, 304].includes(status);
      const data = hasBody ? await readBody(upstream, replyHeaders, maxBytes, signal, stopAfterBytes) : null;
      if (!hasBody) upstream.destroy();
      checkDeadline();
      const response = new Response(data, { status, headers: replyHeaders });
      Object.defineProperty(response, 'url', { value: url.href });
      return { response, visitedUrls, appSchemeTarget: null };
    }
    throw new Error('直播链接跳转次数过多');
  } finally {
    clearTimeout(timer);
  }
}

export const restrictedFetch: RestrictedFetcher = async (url, init, options) =>
  (await requestRestrictedHttp(url, init, options)).response;
