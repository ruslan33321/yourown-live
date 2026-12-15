import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';

const DEFAULT_STREAM_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';

const MAX_REDIRECT_HOPS = 5;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024; // 2 MB post-decompression cap
const MAX_MANIFEST_LINES = 8_000;
const MAX_URIS_PER_MANIFEST = 400;
const MAX_REWRITTEN_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_CHILD_TICKETS_PER_ROOT = 1024;
const MAX_CONCURRENT_UPSTREAMS_PER_RECEIVER = 12;
const ROOT_TICKET_TTL_MS = 2 * 60 * 60 * 1000; // 2h, refreshed while active
const CHILD_TICKET_TTL_MS = 6 * 60 * 1000; // 6m sliding window for HLS segments & retries
const DNS_CACHE_TTL_MS = 20_000;
const UPSTREAM_CONNECT_TIMEOUT_MS = 9_000;
const DEFAULT_MANIFEST_READ_TIMEOUT_MS = 12_000;

const ALLOWED_PUBLIC_PORTS = new Set(['', '80', '443', '8000', '8080', '8443', '8888']);
const BYTE_RANGE_RE = /^bytes=\d*-\d*(?:,\s*\d*-\d*)*$/i;
const SAFE_SEGMENT_MIMES = new Set([
  'video/mp2t',
  'video/mp4',
  'video/iso.segment',
  'video/webm',
  'audio/mp4',
  'audio/aac',
  'audio/mpeg',
  'audio/ac4',
  'application/mp4',
  'application/octet-stream',
]);

export type ProxyTicketKind = 'flv' | 'hls-manifest' | 'hls-segment';

export interface RegisterRootTicketInput {
  kind: 'flv' | 'hls-manifest';
  receiverId: string;
  slotIndex: number;
  epoch: number;
  targetUrl: string;
  referer: string;
  userAgent?: string;
}

interface InternalTicket {
  ticketId: string;
  rootTicketId: string;
  kind: ProxyTicketKind;
  receiverId: string;
  slotIndex: number;
  epoch: number;
  targetUrl: string;
  referer: string;
  userAgent: string;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
  // Populated on root tickets only
  childUrlToTicketId?: Map<string, string>;
  childTicketIds?: Set<string>;
  activeAborters?: Set<() => void>;
}

export interface CastStreamProxyOptions {
  /**
   * Strictly for deterministic local unit tests using 127.0.0.1 / ::1 mock servers.
   * Must remain false in production so loopback and private LAN targets are 100% blocked.
   */
  allowLoopbackForTest?: boolean;
  maxConcurrentPerReceiver?: number;
  maxChildTicketsPerRoot?: number;
  maxUrisPerManifest?: number;
  manifestReadTimeoutMs?: number;
  lookupAllFn?: LookupAll;
  tlsCa?: string | Buffer | Array<string | Buffer>;
  nowFn?: () => number;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').trim().toLowerCase();
  const v4 = parseIpv4Octets(ip);
  if (v4) return v4[0] === 127;
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    const tailV4 = parseIpv4Octets(tail);
    if (tailV4) return tailV4[0] === 127;
  }
  return false;
}

function isPublicUnicastIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 Loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 Link-local / Metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 Benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // Multicast & Reserved 224.0.0.0/4, 240.0.0.0/4
  return true;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) return null; // Reject scoped zone indices

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:192.168.1.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = ip.split('::');
  if (dblParts.length > 2) return null;

  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const segs = s.split(':');
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };

  const left = parseSide(dblParts[0]);
  if (!left) return null;
  if (dblParts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(dblParts[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPublicUnicastIp(rawIp: string): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').trim();
  const family = net.isIP(clean);
  if (family === 4) {
    const octets = parseIpv4Octets(clean);
    return octets ? isPublicUnicastIpv4(octets) : false;
  }
  if (family === 6) {
    const groups = expandIpv6Groups(clean);
    if (!groups) return false;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    // IPv4-mapped ::ffff:a.b.c.d — allow strictly when mapped IPv4 is public unicast
    if (allZeroPrefix && g5 === 0xffff) {
      const octets: [number, number, number, number] = [
        (g6 >>> 8) & 0xff,
        g6 & 0xff,
        (g7 >>> 8) & 0xff,
        g7 & 0xff,
      ];
      return isPublicUnicastIpv4(octets);
    }
    // Default-deny outside IANA Global Unicast 2000::/3 (blocks ::, ::1, ::a.b.c.d,
    // 64:ff9b::/96 NAT64, 100::/64 discard, fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast, etc.)
    if ((g0 & 0xe000) !== 0x2000) {
      return false;
    }
    // Reject special-purpose & transition allocations inside 2000::/3
    if (g0 === 0x2001) {
      if (g1 === 0x0000) return false; // 2001:0000::/32 Teredo
      if (g1 === 0x0002 && g2 === 0x0000) return false; // 2001:0002::/48 Benchmarking
      if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return false; // ORCHID / ORCHIDv2
      if (g1 === 0x0db8) return false; // 2001:db8::/32 Documentation
      // 2001::/23 IETF Protocol Assignments (2001:0000::/23 except global allocations >= 2001:0200::)
      if (g1 < 0x0200) return false;
    }
    if (g0 === 0x2002) {
      return false; // 2002::/16 6to4 transition
    }
    return true;
  }
  return false;
}

export type LookupAll = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

function isFakeIpBenchmarkIpv4(rawIp: string): boolean {
  const octets = parseIpv4Octets(rawIp.trim());
  if (!octets) return false;
  const [a, b, c, d] = octets;
  if (a !== 198 || (b !== 18 && b !== 19)) return false;
  // Exclude RFC 2544 network (198.18.0.0) and broadcast (198.19.255.255) addresses
  if ((b === 18 && c === 0 && d === 0) || (b === 19 && c === 255 && d === 255)) {
    return false;
  }
  return true;
}

const LOCAL_BENCHMARK_IFACE_CACHE_TTL_MS = 5_000;
let cachedLocalBenchmarkIps: { set: Set<string>; expiresAt: number } | null = null;

function getLocalBenchmarkInterfaceIpv4s(): ReadonlySet<string> {
  const now = Date.now();
  if (cachedLocalBenchmarkIps && cachedLocalBenchmarkIps.expiresAt > now) {
    return cachedLocalBenchmarkIps.set;
  }
  const set = new Set<string>();
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.family === 'IPv4' && isFakeIpBenchmarkIpv4(entry.address)) {
          set.add(entry.address);
        }
      }
    }
  } catch {
    // Ignore interface enumeration errors
  }
  cachedLocalBenchmarkIps = { set, expiresAt: now + LOCAL_BENCHMARK_IFACE_CACHE_TTL_MS };
  return set;
}

export function validatePublicDnsRecords(
  hostname: string,
  records: Awaited<ReturnType<LookupAll>>,
  allowLoopbackForTest = false,
  localInterfaceIps?: ReadonlySet<string>
): { address: string; family: 4 | 6 } {
  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }
  let hasPublicIpv4 = false;
  let hasFakeIpIpv4 = false;
  let localBenchIps: ReadonlySet<string> | undefined = localInterfaceIps;

  for (const record of records) {
    const { address, family } = record;
    if (isPublicUnicastIp(address)) {
      if (family === 4 || parseIpv4Octets(address.trim()) !== null) {
        hasPublicIpv4 = true;
      }
      continue;
    }
    if (allowLoopbackForTest && isLoopbackIp(address)) {
      continue;
    }
    // Allow RFC 2544 198.18.0.0/15 TUN Fake-IP DNS records (e.g. Clash/Mihomo/sing-box/OpenClash)
    // while blocking literal IP URLs (still rejected by isPublicUnicastIp) and local TUN gateway IPs.
    if (family === 4 && isFakeIpBenchmarkIpv4(address)) {
      localBenchIps ??= getLocalBenchmarkInterfaceIpv4s();
      if (!localBenchIps.has(address.trim())) {
        hasFakeIpIpv4 = true;
        continue;
      }
    }
    throw new Error(`Blocked private/loopback DNS resolution (${address}) for ${hostname}`);
  }

  if (hasFakeIpIpv4 && hasPublicIpv4) {
    throw new Error(`Blocked mixed Fake-IP and public IPv4 DNS resolution for ${hostname}`);
  }

  const primary = records.find((record) => record.family === 4) ?? records[0];
  return { address: primary.address, family: primary.family === 6 ? 6 : 4 };
}

function validateUrlSyntax(rawUrl: string, allowLoopbackForTest: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid stream URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed stream protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Disallowed credentials in stream URL');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new Error('Empty stream hostname');
  }
  const isTestLoopbackHost =
    allowLoopbackForTest && (host === 'localhost' || isLoopbackIp(host));
  if (!isTestLoopbackHost) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      throw new Error(`Disallowed local hostname: ${host}`);
    }
    if (net.isIP(host) !== 0 && !isPublicUnicastIp(host)) {
      throw new Error(`Blocked non-public IP literal: ${host}`);
    }
    if (!ALLOWED_PUBLIC_PORTS.has(parsed.port)) {
      throw new Error(`Disallowed target port: ${parsed.port}`);
    }
  }
  return parsed;
}

interface ResolvedTarget {
  parsedUrl: URL;
  address: string;
  family: 4 | 6;
}

export class CastStreamProxy {
  private readonly allowLoopbackForTest: boolean;
  private readonly maxConcurrentPerReceiver: number;
  private readonly maxChildTicketsPerRoot: number;
  private readonly maxUrisPerManifest: number;
  private readonly manifestReadTimeoutMs: number;
  private readonly lookupAllFn: LookupAll;
  private readonly tlsCa?: string | Buffer | Array<string | Buffer>;
  private readonly nowFn: () => number;
  private tickets = new Map<string, InternalTicket>();
  private receiverActiveCount = new Map<string, number>();
  private dnsCache = new Map<string, { address: string; family: 4 | 6; expiresAt: number }>();

  constructor(options: CastStreamProxyOptions = {}) {
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest);
    this.maxConcurrentPerReceiver =
      options.maxConcurrentPerReceiver ?? MAX_CONCURRENT_UPSTREAMS_PER_RECEIVER;
    this.maxChildTicketsPerRoot =
      options.maxChildTicketsPerRoot ?? MAX_CHILD_TICKETS_PER_ROOT;
    this.maxUrisPerManifest =
      options.maxUrisPerManifest ?? MAX_URIS_PER_MANIFEST;
    this.manifestReadTimeoutMs =
      options.manifestReadTimeoutMs ?? DEFAULT_MANIFEST_READ_TIMEOUT_MS;
    this.lookupAllFn =
      options.lookupAllFn ??
      ((hostname: string) => dns.promises.lookup(hostname, { all: true, verbatim: true }));
    this.tlsCa = options.tlsCa;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public registerRootTicket(input: RegisterRootTicketInput): string {
    return this.registerRootTicketWithId(input).proxyUrl;
  }

  public registerRootTicketWithId(input: RegisterRootTicketInput): { ticketId: string; proxyUrl: string } {
    validateUrlSyntax(input.targetUrl, this.allowLoopbackForTest);
    this.pruneExpiredTickets();

    const now = this.nowFn();
    const ticketId = crypto.randomBytes(18).toString('base64url');
    const root: InternalTicket = {
      ticketId,
      rootTicketId: ticketId,
      kind: input.kind,
      receiverId: input.receiverId,
      slotIndex: input.slotIndex,
      epoch: input.epoch,
      targetUrl: input.targetUrl,
      referer: input.referer || '',
      userAgent: input.userAgent || DEFAULT_STREAM_UA,
      createdAt: now,
      expiresAt: now + ROOT_TICKET_TTL_MS,
      revoked: false,
      childUrlToTicketId: new Map(),
      childTicketIds: new Set(),
      activeAborters: new Set(),
    };
    this.tickets.set(ticketId, root);
    return { ticketId, proxyUrl: this.buildMediaPath(ticketId, input.kind) };
  }

  public revokeRootTickets(ticketIds: ReadonlyArray<string>): void {
    for (const id of ticketIds) this.revokeRootTicket(id);
  }

  public buildMediaPath(ticketId: string, kind: ProxyTicketKind): string {
    const ext = kind === 'flv' ? 'flv' : kind === 'hls-manifest' ? 'm3u8' : 'seg';
    return `/cast/media/${ticketId}.${ext}`;
  }

  public revokeTicketsForReceiver(receiverId: string, slotIndex?: number, maxEpoch?: number): void {
    for (const ticket of Array.from(this.tickets.values())) {
      if (ticket.ticketId !== ticket.rootTicketId) continue;
      if (ticket.receiverId !== receiverId) continue;
      if (typeof slotIndex === 'number' && ticket.slotIndex !== slotIndex) continue;
      if (typeof maxEpoch === 'number' && ticket.epoch > maxEpoch) continue;
      this.revokeRootTicket(ticket.ticketId);
    }
  }

  public revokeRootTicket(rootTicketId: string): void {
    const root = this.tickets.get(rootTicketId);
    if (!root || root.rootTicketId !== rootTicketId) return;
    root.revoked = true;
    this.tickets.delete(rootTicketId);

    if (root.childTicketIds) {
      for (const childId of root.childTicketIds) {
        const child = this.tickets.get(childId);
        if (child) {
          child.revoked = true;
          this.tickets.delete(childId);
        }
      }
      root.childTicketIds.clear();
    }
    root.childUrlToTicketId?.clear();

    if (root.activeAborters) {
      for (const abortFn of Array.from(root.activeAborters)) {
        try {
          abortFn();
        } catch {
          // Ignore abort cleanup errors
        }
      }
      root.activeAborters.clear();
    }
  }

  public revokeAll(): void {
    for (const ticket of Array.from(this.tickets.values())) {
      if (ticket.ticketId === ticket.rootTicketId) {
        this.revokeRootTicket(ticket.ticketId);
      }
    }
    this.tickets.clear();
    this.receiverActiveCount.clear();
  }

  public getTicketCountForTest(): number {
    return this.tickets.size;
  }

  public getActiveStreamCountForReceiver(receiverId: string): number {
    return this.receiverActiveCount.get(receiverId) ?? 0;
  }

  private pruneExpiredTickets(): void {
    const now = this.nowFn();
    for (const ticket of Array.from(this.tickets.values())) {
      if (ticket.expiresAt <= now) {
        if (ticket.ticketId === ticket.rootTicketId) {
          if (ticket.activeAborters?.size) continue;
          this.revokeRootTicket(ticket.ticketId);
        } else {
          const root = this.tickets.get(ticket.rootTicketId);
          root?.childTicketIds?.delete(ticket.ticketId);
          if (root?.childUrlToTicketId) {
            for (const [k, v] of root.childUrlToTicketId.entries()) {
              if (v === ticket.ticketId) {
                root.childUrlToTicketId.delete(k);
                break;
              }
            }
          }
          this.tickets.delete(ticket.ticketId);
        }
      }
    }
  }

  private getOrMintChildTicket(
    root: InternalTicket,
    kind: 'hls-manifest' | 'hls-segment',
    resolvedTargetUrl: string
  ): string {
    // Validate child URL syntax & port immediately before minting ticket
    validateUrlSyntax(resolvedTargetUrl, this.allowLoopbackForTest);

    const cacheKey = `${kind}|${resolvedTargetUrl}`;
    const map = root.childUrlToTicketId!;
    const set = root.childTicketIds!;
    const now = this.nowFn();

    const existingId = map.get(cacheKey);
    if (existingId) {
      const existing = this.tickets.get(existingId);
      if (existing && !existing.revoked) {
        existing.expiresAt = now + CHILD_TICKET_TTL_MS;
        // Promote MRU order
        map.delete(cacheKey);
        map.set(cacheKey, existingId);
        return this.buildMediaPath(existingId, kind);
      }
      map.delete(cacheKey);
      set.delete(existingId);
    }

    // Enforce bounded child ticket count per root (LRU eviction of oldest window entries)
    while (map.size >= this.maxChildTicketsPerRoot) {
      const oldestEntry = map.entries().next().value as [string, string] | undefined;
      if (!oldestEntry) break;
      const [oldKey, oldId] = oldestEntry;
      map.delete(oldKey);
      set.delete(oldId);
      const evicted = this.tickets.get(oldId);
      if (evicted) {
        evicted.revoked = true;
        this.tickets.delete(oldId);
      }
    }

    const childId = crypto.randomBytes(16).toString('base64url');
    const child: InternalTicket = {
      ticketId: childId,
      rootTicketId: root.ticketId,
      kind,
      receiverId: root.receiverId,
      slotIndex: root.slotIndex,
      epoch: root.epoch,
      targetUrl: resolvedTargetUrl,
      referer: root.referer,
      userAgent: root.userAgent,
      createdAt: now,
      expiresAt: now + CHILD_TICKET_TTL_MS,
      revoked: false,
    };
    this.tickets.set(childId, child);
    map.set(cacheKey, childId);
    set.add(childId);
    return this.buildMediaPath(childId, kind);
  }

  private async validateAndResolveOutboundUrl(rawUrl: string): Promise<ResolvedTarget> {
    const parsed = validateUrlSyntax(rawUrl, this.allowLoopbackForTest);
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const ipFamily = net.isIP(bareHost);

    const isAllowedIp = (ip: string): boolean => {
      if (this.allowLoopbackForTest && isLoopbackIp(ip)) return true;
      return isPublicUnicastIp(ip);
    };

    if (ipFamily === 4 || ipFamily === 6) {
      if (!isAllowedIp(bareHost)) {
        throw new Error(`Blocked non-public IP literal: ${bareHost}`);
      }
      return { parsedUrl: parsed, address: bareHost, family: ipFamily };
    }

    const lowerHost = bareHost.toLowerCase();
    const now = this.nowFn();
    const cached = this.dnsCache.get(lowerHost);
    if (cached && cached.expiresAt > now) {
      return { parsedUrl: parsed, address: cached.address, family: cached.family };
    }

    const records = await this.lookupAllFn(lowerHost);
    const primary = validatePublicDnsRecords(lowerHost, records, this.allowLoopbackForTest);
    if (this.dnsCache.size > 256) {
      const oldest = this.dnsCache.keys().next().value;
      if (oldest) this.dnsCache.delete(oldest);
    }
    this.dnsCache.set(lowerHost, {
      address: primary.address,
      family: primary.family,
      expiresAt: now + DNS_CACHE_TTL_MS,
    });
    return { parsedUrl: parsed, address: primary.address, family: primary.family };
  }

  private async openUpstreamWithRedirects(
    initialUrl: string,
    options: {
      method: 'GET' | 'HEAD';
      referer: string;
      userAgent: string;
      acceptEncoding: string;
      rangeHeader?: string;
    },
    registerCancel: (fn: () => void) => void
  ): Promise<{ upstreamRes: http.IncomingMessage; finalUrl: string }> {
    let currentUrl = initialUrl;
    const seenUrls = new Set<string>([currentUrl]);

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const resolved = await this.validateAndResolveOutboundUrl(currentUrl);
      const isHttps = resolved.parsedUrl.protocol === 'https:';
      const mod = isHttps ? https : http;

      const reqHeaders: Record<string, string> = {
        Host: resolved.parsedUrl.host,
        'User-Agent': options.userAgent,
        Accept: '*/*',
        'Accept-Encoding': options.acceptEncoding,
        Connection: 'close',
      };
      if (options.referer) {
        reqHeaders['Referer'] = options.referer;
      }
      if (options.rangeHeader) {
        reqHeaders['Range'] = options.rangeHeader;
      }

      const pinnedLookup = (
        _hostname: string,
        lookupOpts: unknown,
        cb: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void
      ) => {
        const wantAll =
          Boolean(lookupOpts) &&
          typeof lookupOpts === 'object' &&
          'all' in (lookupOpts as Record<string, unknown>) &&
          Boolean((lookupOpts as { all?: boolean }).all);
        if (wantAll) {
          cb(null, [{ address: resolved.address, family: resolved.family }]);
        } else {
          cb(null, resolved.address, resolved.family);
        }
      };

      const bareTargetHost = resolved.parsedUrl.hostname.replace(/^\[|\]$/g, '');
      const upstreamRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = mod.request(
          {
            protocol: resolved.parsedUrl.protocol,
            hostname: bareTargetHost,
            port:
              resolved.parsedUrl.port ||
              (isHttps ? 443 : 80),
            path: `${resolved.parsedUrl.pathname}${resolved.parsedUrl.search}`,
            method: options.method,
            headers: reqHeaders,
            lookup: pinnedLookup as unknown as typeof dns.lookup,
            // RFC 6066 forbids IP literals in TLS SNI; omit servername for IP literals so IP SAN verification works cleanly
            ...(isHttps && net.isIP(bareTargetHost) === 0 ? { servername: bareTargetHost } : {}),
            ...(isHttps && this.tlsCa ? { ca: this.tlsCa } : {}),
          },
          (res) => {
            clearTimeout(connectTimer);
            resolve(res);
          }
        );

        const connectTimer = setTimeout(() => {
          req.destroy(new Error('Upstream connection timeout'));
        }, UPSTREAM_CONNECT_TIMEOUT_MS);

        registerCancel(() => {
          clearTimeout(connectTimer);
          req.destroy();
        });

        req.on('error', (err) => {
          clearTimeout(connectTimer);
          reject(err);
        });
        req.end();
      });

      const status = upstreamRes.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        const locHeader = upstreamRes.headers.location;
        upstreamRes.resume();
        const loc = Array.isArray(locHeader) ? locHeader[0] : locHeader;
        if (!loc) {
          throw new Error(`Upstream ${status} redirect missing Location header`);
        }
        if (hop === MAX_REDIRECT_HOPS) {
          throw new Error('Upstream exceeded maximum redirect hops');
        }
        const nextUrl = new URL(loc, currentUrl).toString();
        if (seenUrls.has(nextUrl)) {
          throw new Error('Upstream redirect loop detected');
        }
        seenUrls.add(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      return { upstreamRes, finalUrl: currentUrl };
    }

    throw new Error('Upstream redirect limit exceeded');
  }

  public rewriteHlsManifestText(
    manifestText: string,
    finalBaseUrl: string,
    root: InternalTicket
  ): string {
    const lines = manifestText.split(/\r?\n/);
    if (lines.length > MAX_MANIFEST_LINES) {
      throw new Error(`HLS manifest exceeded maximum line count (${MAX_MANIFEST_LINES})`);
    }

    // Cap distinct URIs per manifest strictly <= both maxUrisPerManifest and maxChildTicketsPerRoot
    // so minting a single manifest NEVER evicts its own earlier tickets!
    const maxDistinctUris = Math.min(this.maxUrisPerManifest, this.maxChildTicketsPerRoot);
    const stagedUris = new Map<string, { kind: 'hls-manifest' | 'hls-segment'; url: string }>();

    const classifyTagChildKind = (trimmedTag: string): 'hls-manifest' | 'hls-segment' => {
      if (
        trimmedTag.startsWith('#EXT-X-MEDIA') ||
        trimmedTag.startsWith('#EXT-X-I-FRAME-STREAM-INF') ||
        trimmedTag.startsWith('#EXT-X-RENDITION-REPORT')
      ) {
        return 'hls-manifest';
      }
      return 'hls-segment';
    };

    const stageRef = (
      rawRef: string,
      childKind: 'hls-manifest' | 'hls-segment'
    ): string | null => {
      const trimmed = rawRef.trim();
      if (!trimmed) return null;
      const resolvedUrl = new URL(trimmed, finalBaseUrl).toString();
      validateUrlSyntax(resolvedUrl, this.allowLoopbackForTest);
      const cacheKey = `${childKind}|${resolvedUrl}`;
      if (!stagedUris.has(cacheKey)) {
        if (stagedUris.size >= maxDistinctUris) {
          throw new Error(`HLS manifest exceeded distinct URI safety cap (${maxDistinctUris})`);
        }
        stagedUris.set(cacheKey, { kind: childKind, url: resolvedUrl });
      }
      return cacheKey;
    };

    // Pass 1: validate every URI and enforce line & distinct URI caps BEFORE minting any tickets
    let expectVariantPlaylistUri = false;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
          expectVariantPlaylistUri = true;
          continue;
        }
        if (trimmed.includes('URI="')) {
          const childKind = classifyTagChildKind(trimmed);
          const re = /URI="([^"]+)"/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(rawLine)) !== null) {
            stageRef(m[1], childKind);
          }
        }
        continue;
      }
      const kind: 'hls-manifest' | 'hls-segment' = expectVariantPlaylistUri
        ? 'hls-manifest'
        : 'hls-segment';
      expectVariantPlaylistUri = false;
      stageRef(trimmed, kind);
    }

    // Pass 2: mint/refresh all validated tickets atomically (guaranteed <= maxChildTicketsPerRoot)
    const mintedPaths = new Map<string, string>();
    for (const [cacheKey, entry] of stagedUris.entries()) {
      mintedPaths.set(cacheKey, this.getOrMintChildTicket(root, entry.kind, entry.url));
    }

    // Pass 3: assemble rewritten manifest while enforcing total output byte cap
    const out: string[] = [];
    let outByteEstimate = 0;
    expectVariantPlaylistUri = false;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      let nextLine = rawLine;
      if (trimmed) {
        if (trimmed.startsWith('#')) {
          if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
            expectVariantPlaylistUri = true;
          } else if (trimmed.includes('URI="')) {
            const childKind = classifyTagChildKind(trimmed);
            nextLine = rawLine.replace(/URI="([^"]+)"/g, (full, uriVal: string) => {
              const trimmedUri = String(uriVal || '').trim();
              if (!trimmedUri) return full;
              const resolvedUrl = new URL(trimmedUri, finalBaseUrl).toString();
              const proxyPath = mintedPaths.get(`${childKind}|${resolvedUrl}`);
              return proxyPath ? `URI="${proxyPath}"` : full;
            });
          }
        } else {
          const kind: 'hls-manifest' | 'hls-segment' = expectVariantPlaylistUri
            ? 'hls-manifest'
            : 'hls-segment';
          expectVariantPlaylistUri = false;
          const resolvedUrl = new URL(trimmed, finalBaseUrl).toString();
          nextLine = mintedPaths.get(`${kind}|${resolvedUrl}`) ?? rawLine;
        }
      }
      outByteEstimate += Buffer.byteLength(nextLine, 'utf-8') + 1;
      if (outByteEstimate > MAX_REWRITTEN_MANIFEST_BYTES) {
        throw new Error('Rewritten HLS manifest exceeded 2MB output safety cap');
      }
      out.push(nextLine);
    }

    return out.join('\n');
  }

  private async readBoundedManifestBody(
    upstreamRes: http.IncomingMessage
  ): Promise<string> {
    const encoding = String(upstreamRes.headers['content-encoding'] || '')
      .trim()
      .toLowerCase();

    return new Promise<string>((resolve, reject) => {
      let source: NodeJS.ReadableStream = upstreamRes;
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        const gunzip = zlib.createGunzip();
        upstreamRes.pipe(gunzip);
        source = gunzip;
      } else if (encoding === 'deflate') {
        const inflate = zlib.createInflate();
        upstreamRes.pipe(inflate);
        source = inflate;
      } else if (encoding && encoding !== 'identity') {
        upstreamRes.destroy();
        reject(new Error(`Unsupported manifest Content-Encoding: ${encoding}`));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const bodyDeadlineTimer = setTimeout(() => {
        fail(new Error('Upstream HLS manifest body read timeout'));
      }, this.manifestReadTimeoutMs);

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(bodyDeadlineTimer);
        upstreamRes.destroy();
        if (source !== upstreamRes && 'destroy' in source && typeof source.destroy === 'function') {
          source.destroy();
        }
        reject(err);
      };

      source.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_MANIFEST_BYTES) {
          fail(new Error('Upstream HLS manifest exceeded 2MB safety cap'));
          return;
        }
        chunks.push(buf);
      });
      source.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(bodyDeadlineTimer);
        resolve(Buffer.concat(chunks).toString('utf-8'));
      });
      source.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      upstreamRes.on('error', (err) => fail(err));
    });
  }

  public async handleMediaRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    authorizedReceiverId: string | ReadonlySet<string>
  ): Promise<void> {
    if (typeof authorizedReceiverId === 'string' ? !authorizedReceiverId : !authorizedReceiverId.size) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Unauthorized receiver');
      return;
    }
    const method = req.method === 'HEAD' ? 'HEAD' : req.method === 'GET' ? 'GET' : null;
    if (!method) {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const urlObj = new URL(req.url || '/', 'http://localhost');
    const match = /^\/cast\/media\/([A-Za-z0-9_-]+)\.(flv|m3u8|seg)$/.exec(urlObj.pathname);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    this.pruneExpiredTickets();
    const ticketId = match[1];
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.revoked) {
      res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Stream ticket expired or revoked');
      return;
    }

    const root = this.tickets.get(ticket.rootTicketId);
    if (!root || root.revoked) {
      res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Root stream session revoked');
      return;
    }

    const authenticatedReceiverId = ticket.receiverId;
    const matches = typeof authorizedReceiverId === 'string'
      ? authorizedReceiverId === authenticatedReceiverId
      : authorizedReceiverId.has(authenticatedReceiverId);
    if (!matches || root.receiverId !== authenticatedReceiverId) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Ticket bound to a different receiver');
      return;
    }

    const activeCount = this.receiverActiveCount.get(authenticatedReceiverId) ?? 0;
    if (activeCount >= this.maxConcurrentPerReceiver) {
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Too many concurrent media streams for receiver');
      return;
    }

    // Refresh sliding TTL while actively polled
    const now = this.nowFn();
    root.expiresAt = Math.max(root.expiresAt, now + ROOT_TICKET_TTL_MS);
    if (ticket !== root) {
      ticket.expiresAt = Math.max(ticket.expiresAt, now + CHILD_TICKET_TTL_MS);
    }

    this.receiverActiveCount.set(authenticatedReceiverId, activeCount + 1);
    let currentCancel: (() => void) | null = null;
    let cleanedUp = false;

    const abortUpstream = () => {
      if (currentCancel) {
        const fn = currentCancel;
        currentCancel = null;
        try {
          fn();
        } catch {
          // Ignore
        }
      }
    };

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      root.activeAborters?.delete(abortUpstream);
      abortUpstream();
      const cur = this.receiverActiveCount.get(authenticatedReceiverId) ?? 1;
      if (cur <= 1) {
        this.receiverActiveCount.delete(authenticatedReceiverId);
      } else {
        this.receiverActiveCount.set(authenticatedReceiverId, cur - 1);
      }
    };

    root.activeAborters?.add(abortUpstream);
    req.on('close', cleanup);
    res.on('close', cleanup);

    try {
      const rawRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      const validRange =
        ticket.kind === 'hls-segment' && rawRange && BYTE_RANGE_RE.test(rawRange)
          ? rawRange
          : undefined;

      const { upstreamRes, finalUrl } = await this.openUpstreamWithRedirects(
        ticket.targetUrl,
        {
          method,
          referer: ticket.referer,
          userAgent: ticket.userAgent,
          acceptEncoding:
            ticket.kind === 'hls-manifest' ? 'gzip, deflate, identity' : 'identity',
          rangeHeader: validRange,
        },
        (cancelFn) => {
          currentCancel = cancelFn;
          if (cleanedUp || root.revoked || ticket.revoked) {
            cancelFn();
          }
        }
      );

      // Ensure abortUpstream also tears down the active response stream
      currentCancel = () => {
        upstreamRes.destroy();
      };
      if (cleanedUp || root.revoked || ticket.revoked) {
        upstreamRes.destroy();
        cleanup();
        return;
      }

      const upstreamStatus = upstreamRes.statusCode ?? 502;

      if (ticket.kind === 'hls-manifest') {
        if (upstreamStatus < 200 || upstreamStatus >= 300) {
          upstreamRes.resume();
          res.writeHead(upstreamStatus, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(`Upstream manifest HTTP ${upstreamStatus}`);
          cleanup();
          return;
        }

        if (method === 'HEAD') {
          upstreamRes.resume();
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end();
          cleanup();
          return;
        }

        const rawManifest = await this.readBoundedManifestBody(upstreamRes);
        if (cleanedUp || root.revoked || ticket.revoked) {
          cleanup();
          return;
        }
        const rewritten = this.rewriteHlsManifestText(rawManifest, finalUrl, root);
        const bodyBuf = Buffer.from(rewritten, 'utf-8');
        // Strip stale Content-Encoding / ETag / upstream Content-Length; emit exact fresh length
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Content-Length': String(bodyBuf.byteLength),
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(bodyBuf);
        cleanup();
        return;
      }

      // Binary media stream (HTTP-FLV or HLS TS/fMP4/KEY segment)
      const outHeaders: Record<string, string> = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };

      if (ticket.kind === 'flv') {
        outHeaders['Content-Type'] = 'video/x-flv';
      } else {
        const upTypeRaw = upstreamRes.headers['content-type'];
        const upTypeBase = String((Array.isArray(upTypeRaw) ? upTypeRaw[0] : upTypeRaw) || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        outHeaders['Content-Type'] = SAFE_SEGMENT_MIMES.has(upTypeBase)
          ? upTypeBase
          : 'application/octet-stream';
      }

      const contentRange = upstreamRes.headers['content-range'];
      if (contentRange) {
        outHeaders['Content-Range'] = Array.isArray(contentRange) ? contentRange[0] : contentRange;
      }
      const acceptRanges = upstreamRes.headers['accept-ranges'];
      if (acceptRanges && ticket.kind === 'hls-segment') {
        outHeaders['Accept-Ranges'] = Array.isArray(acceptRanges) ? acceptRanges[0] : acceptRanges;
      }
      const hasTransferEnc = Boolean(upstreamRes.headers['transfer-encoding']);
      const hasContentEnc = Boolean(upstreamRes.headers['content-encoding']);
      const contentLen = upstreamRes.headers['content-length'];
      if (contentLen && !hasTransferEnc && !hasContentEnc && ticket.kind === 'hls-segment') {
        outHeaders['Content-Length'] = Array.isArray(contentLen) ? contentLen[0] : contentLen;
      }

      res.writeHead(upstreamStatus, outHeaders);
      if (method === 'HEAD') {
        upstreamRes.resume();
        res.end();
        cleanup();
        return;
      }

      // Backpressure-controlled pipeline: pauses upstream socket reads automatically when client TCP buffer fills
      pipeline(upstreamRes, res, () => {
        cleanup();
      });
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : 'Upstream stream proxy failed';
        const isBlocked = /Blocked|Disallowed|Invalid stream URL/i.test(msg);
        res.writeHead(isBlocked ? 403 : 502, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(isBlocked ? 'Forbidden stream target' : 'Bad Gateway');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  }

  public async probeStreamHead(
    rawUrl: string,
    options: {
      referer?: string;
      userAgent?: string;
      readFirstBytes?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<{
    ok: boolean;
    status: number;
    finalUrl: string;
    contentType: string;
    headBytes: Buffer;
  }> {
    const cancelFns = new Set<() => void>();
    const abortAll = () => {
      for (const fn of Array.from(cancelFns)) {
        try {
          fn();
        } catch {
          // Ignore
        }
      }
      cancelFns.clear();
    };

    const timeoutMs = options.timeoutMs ?? 2500;
    const timer = setTimeout(abortAll, timeoutMs);
    const onAbort = () => abortAll();
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new Error('Aborted');
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const { upstreamRes, finalUrl } = await this.openUpstreamWithRedirects(
        rawUrl,
        {
          method: 'GET',
          referer: options.referer || '',
          userAgent: options.userAgent || DEFAULT_STREAM_UA,
          acceptEncoding: 'identity',
        },
        (fn) => cancelFns.add(fn)
      );

      const status = upstreamRes.statusCode ?? 502;
      const ctRaw = upstreamRes.headers['content-type'];
      const contentType = String((Array.isArray(ctRaw) ? ctRaw[0] : ctRaw) || '').toLowerCase();
      const wantBytes = Math.max(0, options.readFirstBytes ?? 0);

      if (status < 200 || status >= 300 || wantBytes === 0) {
        upstreamRes.destroy();
        return {
          ok: status >= 200 && status < 300,
          status,
          finalUrl,
          contentType,
          headBytes: Buffer.alloc(0),
        };
      }

      const headBytes = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let collected = 0;
        let done = false;
        const finish = (buf: Buffer) => {
          if (done) return;
          done = true;
          upstreamRes.destroy();
          resolve(buf);
        };
        upstreamRes.on('data', (c: Buffer | string) => {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
          chunks.push(b);
          collected += b.length;
          if (collected >= wantBytes) {
            finish(Buffer.concat(chunks).subarray(0, wantBytes));
          }
        });
        upstreamRes.on('end', () => finish(Buffer.concat(chunks)));
        upstreamRes.on('error', (err) => {
          if (!done) {
            done = true;
            reject(err);
          }
        });
      });

      return {
        ok: true,
        status,
        finalUrl,
        contentType,
        headBytes,
      };
    } finally {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      abortAll();
    }
  }
}

export async function probeVerifiedPublicUrl(
  rawUrl: string,
  options: {
    referer?: string;
    userAgent?: string;
    readFirstBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    allowLoopbackForTest?: boolean;
    lookupAllFn?: LookupAll;
  } = {}
): Promise<{
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  headBytes: Buffer;
}> {
  const ephemeralProxy = new CastStreamProxy({
    allowLoopbackForTest: options.allowLoopbackForTest,
    lookupAllFn: options.lookupAllFn,
  });
  return ephemeralProxy.probeStreamHead(rawUrl, options);
}
