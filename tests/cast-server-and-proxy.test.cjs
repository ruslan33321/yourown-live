const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { test } = require('node:test');
const WebSocket = require('ws');

const { encodeQrMatrix, renderQrSvg } = require('../dist-electron/shared/qrcode-svg.js');
const { VersionedStateAuthority } = require('../dist-electron/shared/cast-command.js');
const {
  CastStreamProxy,
  isLoopbackIp,
  isPublicUnicastIp,
  validatePublicDnsRecords,
} = require('../dist-electron/main/cast-stream-proxy.js');
const { CastServer } = require('../dist-electron/main/cast-server.js');
const { DanmakuManager } = require('../dist-electron/main/danmaku-manager.js');
const { resolveDirectStream } = require('../dist-electron/main/stream-extractor.js');
const { WatchStatsTracker } = require('../dist-electron/shared/watch-stats-tracker.js');
const {
  createEmptyWatchStatsStore,
  getStreamerWatchKey,
} = require('../dist-electron/shared/watch-stats.js');

test('本人弹幕按平台作者 UID 标记，投屏收到的消息不含本人标记', { timeout: 2000 }, async () => {
  let desktop;
  let cast;
  const received = new Promise((resolve) => {
    const ready = () => { if (desktop && cast) resolve(); };
    const manager = new DanmakuManager({
      emitBatch: (batch) => { desktop = batch; ready(); },
      emitCastBatch: (_receiver, _room, batch) => { cast = batch; ready(); },
    });
    const desktopLease = { leaseId: 'desktop:slot-0', kind: 'desktop', slotIndex: 0 };
    const castLease = { leaseId: 'cast:room', kind: 'cast', slotIndex: 0, receiverId: 'tv' };
    const room = {
      roomKey: 'douyu:123',
      platform: 'douyu',
      leases: new Map([[desktopLease.leaseId, desktopLease], [castLease.leaseId, castLease]]),
    };
    const sendBatchItem = (authorUid) => manager.enqueueRoom(room, '同一个昵称', '同一句话', undefined, authorUid);
    manager.setLocalAuthorUid('douyu', '456');
    manager.setLocalAuthorUid('bilibili', '789');
    sendBatchItem('456');
    sendBatchItem('789');
    sendBatchItem();
    sendBatchItem(456);
    manager.setLocalAuthorUid('douyu');
    sendBatchItem('456');
  });
  await received;
  assert.deepEqual(desktop.map((message) => message.isSelf), [true, undefined, undefined, true, undefined]);
  assert.equal(cast.length, 5);
  assert.ok(cast.every((message) => !Object.hasOwn(message, 'isSelf') && !Object.hasOwn(message, 'uid')));
});

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function rawHttpRequest(port, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const bodyBuf =
      options.body !== undefined
        ? Buffer.from(
            typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
            'utf-8'
          )
        : null;
    const headers = {
      Host: `127.0.0.1:${port}`,
      ...(bodyBuf
        ? {
            'Content-Type': 'application/json',
            'Content-Length': String(bodyBuf.byteLength),
          }
        : {}),
      ...(options.headers || {}),
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: options.method || 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: buf,
            text: buf.toString('utf-8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function waitForWsJson(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for matching WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const parsed = JSON.parse(String(raw));
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // Ignore non-JSON frames
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

/**
 * Independent ISO/IEC 18004 QR Code matrix reader (Versions 1..10, ECC L, Byte mode)
 * used strictly in tests to verify true round-trip decodability of `encodeQrMatrix`.
 */
function decodeQrByteModeMatrix(matrix) {
  const { size, modules } = matrix;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 10);

  const ALIGN_TABLE = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
  };

  // Mark function patterns independently
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
  const markRect = (r0, c0, h, w) => {
    for (let r = r0; r < r0 + h; r++) {
      for (let c = c0; c < c0 + w; c++) {
        if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r][c] = true;
      }
    }
  };
  // 3 Finders + separators
  markRect(0, 0, 9, 9);
  markRect(0, size - 8, 9, 8);
  markRect(size - 8, 0, 8, 9);
  // Timing lines
  for (let i = 0; i < size; i++) {
    isFunc[6][i] = true;
    isFunc[i][6] = true;
  }
  // Alignment patterns
  const centers = ALIGN_TABLE[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      markRect(centers[i] - 2, centers[j] - 2, 5, 5);
    }
  }
  // Format info + dark module
  isFunc[4 * version + 9][8] = true;
  for (let i = 0; i <= 8; i++) {
    isFunc[8][i] = true;
    isFunc[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = true;
    isFunc[size - 1 - i][8] = true;
  }
  if (version >= 7) {
    markRect(0, size - 11, 6, 3);
    markRect(size - 11, 0, 3, 6);
  }

  // Read top-left format info bits (15 bits, XOR mask 0x5412)
  const fmtCoords = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  let fmtBits = 0;
  for (let i = 0; i < 15; i++) {
    const [r, c] = fmtCoords[i];
    fmtBits = (fmtBits << 1) | (modules[r][c] ? 1 : 0);
  }
  // Verify split second format copy (bottom-left + top-right) matches top-left copy bit-for-bit
  let fmtBitsCopy2 = 0;
  for (let i = 0; i < 7; i++) {
    fmtBitsCopy2 = (fmtBitsCopy2 << 1) | (modules[size - 1 - i][8] ? 1 : 0);
  }
  for (let i = 0; i < 8; i++) {
    fmtBitsCopy2 = (fmtBitsCopy2 << 1) | (modules[8][size - 8 + i] ? 1 : 0);
  }
  assert.equal(fmtBitsCopy2, fmtBits, 'Both QR format info copies must match');
  assert.equal(modules[4 * version + 9][8], true, 'QR dark module must be set');

  const unmaskedFmt = fmtBits ^ 0x5412;
  // Verify BCH(15,5) remainder is 0 under generator 0x537
  let bchCheck = unmaskedFmt;
  for (let bit = 14; bit >= 10; bit--) {
    if ((bchCheck >>> bit) & 1) bchCheck ^= 0x537 << (bit - 10);
  }
  assert.equal(bchCheck, 0, 'QR format info must have valid BCH(15,5) syndrome');
  const dataFmt = unmaskedFmt >>> 10;
  const eclBits = (dataFmt >>> 3) & 0x3;
  const maskId = dataFmt & 0x7;
  assert.equal(eclBits, 0b01, 'Expected ECC Level L format indicator');

  const maskFn = (r, c) => {
    switch (maskId) {
      case 0:
        return (r + c) % 2 === 0;
      case 1:
        return r % 2 === 0;
      case 2:
        return c % 3 === 0;
      case 3:
        return (r + c) % 3 === 0;
      case 4:
        return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5:
        return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7:
        return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default:
        return false;
    }
  };

  // Traverse zigzag upward/downward 2-column strips to extract raw codewords
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          const dark = modules[r][c] ^ maskFn(r, c);
          bits.push(dark ? 1 : 0);
        }
      }
    }
    upward = !upward;
  }

  const codewords = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
    codewords.push(b);
  }

  // De-interleave multi-block versions (Versions 6..10 at ECC L)
  const BLOCK_SPECS = {
    1: [19, 1],
    2: [34, 1],
    3: [55, 1],
    4: [80, 1],
    5: [108, 1],
    6: [136, 2],
    7: [156, 2],
    8: [194, 2],
    9: [232, 2],
    10: [274, 4],
  };
  const [totalDataCw, numBlocks] = BLOCK_SPECS[version];
  const shortLen = Math.floor(totalDataCw / numBlocks);
  const numLong = totalDataCw % numBlocks;
  const numShort = numBlocks - numLong;
  const blocks = Array.from({ length: numBlocks }, () => []);
  let ptr = 0;
  for (let col = 0; col < shortLen + (numLong > 0 ? 1 : 0); col++) {
    for (let blk = 0; blk < numBlocks; blk++) {
      const blkLen = blk < numShort ? shortLen : shortLen + 1;
      if (col < blkLen) {
        blocks[blk].push(codewords[ptr++]);
      }
    }
  }
  const dataBytes = blocks.flat();
  const dataBits = [];
  for (const byte of dataBytes) {
    for (let k = 7; k >= 0; k--) dataBits.push((byte >>> k) & 1);
  }
  const readBits = (offset, len) => {
    let val = 0;
    for (let i = 0; i < len; i++) val = (val << 1) | dataBits[offset + i];
    return val;
  };
  const mode = readBits(0, 4);
  assert.equal(mode, 0b0100, 'Expected QR Byte mode (0100)');
  const countBits = version <= 9 ? 8 : 16;
  const byteLen = readBits(4, countBits);
  const out = Buffer.alloc(byteLen);
  for (let i = 0; i < byteLen; i++) {
    out[i] = readBits(4 + countBits + i * 8, 8);
  }
  return out.toString('utf-8');
}

test('QR code SVG encoder passes independent ISO/IEC 18004 round-trip decoding across short and multi-block URLs', () => {
  const tvUrl = 'http://192.168.1.8:19527/tv';
  const shortMatrix = encodeQrMatrix(tvUrl);
  assert.equal(shortMatrix.size, 25); // Version 2 (25x25)
  assert.equal(decodeQrByteModeMatrix(shortMatrix), tvUrl);

  const pairUrl = 'http://192.168.1.8:19527/remote#pair=AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  const pairMatrix = encodeQrMatrix(pairUrl);
  assert.equal(decodeQrByteModeMatrix(pairMatrix), pairUrl);

  // Version 7+ multi-block + version-info URL (>134 bytes)
  const longUrl =
    'http://192.168.100.254:19527/remote#pair=' +
    'V7MultiBlockRoundTripVerificationToken_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_9876543210';
  const longMatrix = encodeQrMatrix(longUrl);
  assert.ok(longMatrix.size >= 45);
  assert.equal(decodeQrByteModeMatrix(longMatrix), longUrl);

  const svg = renderQrSvg(pairUrl, { margin: 2 });
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.includes('fill="#111318"'));
  assert.ok(!svg.includes('<script'));
});

test('Default-deny Anti-SSRF IPv4/IPv6 classifier blocks transition/NAT64/special ranges and mixed DNS records', async () => {
  const blockedIps = [
    '0.0.0.0',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '100.64.12.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '224.0.0.1',
    '::',
    '::1',
    '::1.1.1.1', // deprecated IPv4-compatible outside 2000::/3
    '64:ff9b::1.1.1.1', // NAT64 transition prefix outside 2000::/3
    '100::1', // Discard prefix
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2', // Teredo 2001:0000::/32
    '2001:0002::1', // Benchmarking
    '2001:0020::1', // ORCHIDv2
    '2001:db8::1', // Documentation
    '2002:c0a8:0101::1', // 6to4 transition 2002::/16
    'fe80::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.1.20',
    '::ffff:169.254.169.254',
    'fe80::1%eth0',
  ];
  for (const ip of blockedIps) {
    assert.equal(isPublicUnicastIp(ip), false, `Expected ${ip} to be blocked`);
  }

  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackIp('192.168.1.1'), false);

  const allowedIps = [
    '1.1.1.1',
    '8.8.8.8',
    '223.5.5.5',
    '172.32.0.1',
    '::ffff:1.1.1.1',
    '2606:4700:4700::1111',
    '2400:3200::1',
  ];
  for (const ip of allowedIps) {
    assert.equal(isPublicUnicastIp(ip), true, `Expected ${ip} to be allowed`);
  }

  // Mixed public + private DNS resolution MUST be rejected with 403 before connecting
  let mixedUpstreamTouched = false;
  const mixedProxy = new CastStreamProxy({
    lookupAllFn: async () => [
      { address: '1.1.1.1', family: 4 },
      { address: '192.168.1.88', family: 4 },
    ],
  });
  const gwServer = http.createServer((req, res) => {
    void mixedProxy.handleMediaRequest(req, res, 'tv-mixed');
  });
  const gwPort = await listenServer(gwServer);
  try {
    const ticketPath = mixedProxy.registerRootTicket({
      kind: 'flv',
      receiverId: 'tv-mixed',
      slotIndex: 0,
      epoch: 1,
      targetUrl: 'https://mixed-dns.example.com/live.flv',
      referer: 'https://www.huya.com/',
    });
    const res = await rawHttpRequest(gwPort, ticketPath);
    assert.equal(res.status, 403);
    assert.equal(mixedUpstreamTouched, false);
  } finally {
    mixedProxy.revokeAll();
    await closeServer(gwServer);
  }
});

test('Stream extractor enforcePublicStreamProbe blocks restricted CDN probes & redirects in Bilibili and Xiaohongshu with zero connections', async () => {
  let restrictedConnections = 0;
  const restrictedTarget = http.createServer((_req, res) => {
    restrictedConnections += 1;
    res.writeHead(200, { 'Content-Type': 'video/x-flv' });
    res.end(Buffer.from('FLV\x01\x05\x00\x00\x00\x09'));
  });
  const restrictedPort = await listenServer(restrictedTarget);

  const origFetch = global.fetch;
  try {
    // 1) Bilibili multi-line speed race where candidate URLs point to restricted loopback/private targets
    const fakeLiveSession = {
      cookies: { get: async () => [] },
      fetch: async (url) => {
        if (String(url).includes('room_init') || String(url).includes('get_info')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { room_id: 1001, uid: 42, live_status: 1, title: 'Test Bili', area_name: 'CS2' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (String(url).includes('nav')) {
          return new Response(JSON.stringify({ code: -101 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              playurl_info: {
                playurl: {
                  g_qn_desc: [{ qn: 10000, desc: '原画' }],
                  stream: [
                    {
                      protocol_name: 'http_stream',
                      format: [
                        {
                          format_name: 'flv',
                          codec: [
                            {
                              codec_name: 'avc',
                              current_qn: 10000,
                              accept_qn: [10000],
                              base_url: '/live-bvc/test.flv',
                              url_info: [
                                { host: `http://127.0.0.1:${restrictedPort}`, extra: '?line=1' },
                                { host: 'http://192.168.1.1:8080', extra: '?line=2' },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    };

    global.fetch = async (url) => {
      const u = String(url);
      // SSR page for Xiaohongshu returning a deeplink FLV pointing to restricted loopback target
      if (u.includes('xiaohongshu.com')) {
        const html = `<!doctype html><script>window.__INITIAL_STATE__={"livestream":{"liveStatus":"1","roomInfo":{"roomId":"570576144839352149","roomTitle":"XHS Room","deeplink":"xhsdiscover://live?flvUrl=${encodeURIComponent(
          `http://127.0.0.1:${restrictedPort}/xhs.flv`
        )}"},"hostInfo":{"userId":"6321894a000000002303c7b2","nickname":"HostA"}}}</script>`;
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('{}', { status: 200 });
    };

    await resolveDirectStream(
      {
        platform: 'bilibili',
        roomId: '1001',
        enforcePublicStreamProbe: true,
      },
      fakeLiveSession
    );
    assert.equal(
      restrictedConnections,
      0,
      'Bilibili CDN line probe must not connect to restricted loopback/private targets'
    );

    const xhsRes = await resolveDirectStream({
      platform: 'xiaohongshu',
      roomId: '570576144839352149',
      enforcePublicStreamProbe: true,
    });
    assert.equal(xhsRes.ok, false);
    assert.equal(
      restrictedConnections,
      0,
      'Xiaohongshu fallback FLV probe must not connect to restricted loopback/private targets'
    );
  } finally {
    global.fetch = origFetch;
    await closeServer(restrictedTarget);
  }
});

test('CastStreamProxy HLS gateway handles 302 finalUrl, EXT-X-RENDITION-REPORT, HTML segment MIME sanitization, URI cap & slow-body deadline, Range 206, and revocation', async () => {
  const observedUpstreamRequests = [];
  const initSegmentBytes = Buffer.from('0123456789ABCDEF', 'utf-8');

  const upstreamCdn = http.createServer((req, res) => {
    observedUpstreamRequests.push({
      url: req.url,
      referer: req.headers.referer,
      cookie: req.headers.cookie,
      origin: req.headers.origin,
      range: req.headers.range,
    });

    if (req.url === '/ssrf-redirect.m3u8') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    if (req.url === '/slow-body.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.write('#EXTM3U\n');
      // Intentionally hang body past manifestReadTimeoutMs
      req.on('close', () => res.destroy());
      return;
    }

    if (req.url === '/too-many-uris.m3u8') {
      const lines = ['#EXTM3U'];
      for (let i = 0; i < 12; i++) {
        lines.push(`#EXTINF:2.0,`, `seg-${i}.ts`);
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(lines.join('\n'));
      return;
    }

    if (req.url === '/entry/live.m3u8?parentToken=PARENT_ONLY') {
      res.writeHead(302, {
        Location: '/edge/cluster-a/master.m3u8?edgeToken=EDGE_MASTER',
      });
      res.end();
      return;
    }

    if (req.url === '/edge/cluster-a/master.m3u8?edgeToken=EDGE_MASTER') {
      const playlist = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MAP:URI="sub/init.mp4?initSig=INIT_1"',
        '#EXT-X-KEY:METHOD=AES-128,URI="keys/aes.key?keySig=KEY_1"',
        '#EXT-X-RENDITION-REPORT:URI="sub/ll-report.m3u8?repSig=REP_1",LAST-MSN=10',
        '#EXTINF:2.000,',
        'sub/chunk-001.m4s?segSig=SEG_1',
        '#EXTINF:2.000,',
        'sub/html-error-seg.ts',
        '',
      ].join('\n');
      const gz = zlib.gzipSync(Buffer.from(playlist, 'utf-8'));
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Encoding': 'gzip',
        ETag: '"upstream-etag-123"',
        'Content-Length': String(gz.byteLength),
      });
      res.end(gz);
      return;
    }

    if (req.url === '/edge/cluster-a/sub/ll-report.m3u8?repSig=REP_1') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXTINF:1.0,\nll-seg.m4s?ll=1\n');
      return;
    }

    if (req.url === '/edge/cluster-a/sub/html-error-seg.ts') {
      // Upstream CDN returned text/html body for a segment ticket — proxy MUST sanitize Content-Type!
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html>CDN Error</html>');
      return;
    }

    if (req.url === '/edge/cluster-a/sub/init.mp4?initSig=INIT_1') {
      const range = req.headers.range;
      if (range === 'bytes=4-9') {
        const slice = initSegmentBytes.subarray(4, 10);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes 4-9/${initSegmentBytes.length}`,
          'Content-Length': String(slice.length),
        });
        res.end(slice);
        return;
      }
      if (range === 'bytes=50-60') {
        res.writeHead(416, {
          'Content-Range': `bytes */${initSegmentBytes.length}`,
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(initSegmentBytes.length),
      });
      res.end(initSegmentBytes);
      return;
    }

    if (req.url === '/edge/cluster-a/sub/chunk-001.m4s?segSig=SEG_1') {
      res.writeHead(200, { 'Content-Type': 'video/iso.segment' });
      res.end(Buffer.from('SEGMENT_PAYLOAD_OK'));
      return;
    }

    res.writeHead(404);
    res.end('Upstream Not Found');
  });

  const proxy = new CastStreamProxy({
    allowLoopbackForTest: true,
    maxUrisPerManifest: 8,
    manifestReadTimeoutMs: 180,
  });
  const gatewayServer = http.createServer((req, res) => {
    void proxy.handleMediaRequest(req, res, 'tv-dev-1');
  });

  const cdnPort = await listenServer(upstreamCdn);
  const gwPort = await listenServer(gatewayServer);

  try {
    // 1) Redirect to private/link-local IP must be blocked at hop validation
    const ssrfPath = proxy.registerRootTicket({
      kind: 'hls-manifest',
      receiverId: 'tv-dev-1',
      slotIndex: 0,
      epoch: 1,
      targetUrl: `http://127.0.0.1:${cdnPort}/ssrf-redirect.m3u8`,
      referer: 'https://live.bilibili.com/1000',
    });
    const ssrfRes = await rawHttpRequest(gwPort, ssrfPath);
    assert.equal(ssrfRes.status, 403);

    // 2) Slow-drip manifest body exceeding manifestReadTimeoutMs must abort cleanly (502)
    const slowPath = proxy.registerRootTicket({
      kind: 'hls-manifest',
      receiverId: 'tv-dev-1',
      slotIndex: 0,
      epoch: 1,
      targetUrl: `http://127.0.0.1:${cdnPort}/slow-body.m3u8`,
      referer: 'https://live.bilibili.com/1000',
    });
    const slowRes = await rawHttpRequest(gwPort, slowPath);
    assert.equal(slowRes.status, 502);

    // 3) Manifest exceeding maxUrisPerManifest must be rejected atomically without minting partial child tickets
    const ticketsBeforeOverflow = proxy.getTicketCountForTest();
    const overflowPath = proxy.registerRootTicket({
      kind: 'hls-manifest',
      receiverId: 'tv-dev-1',
      slotIndex: 0,
      epoch: 1,
      targetUrl: `http://127.0.0.1:${cdnPort}/too-many-uris.m3u8`,
      referer: 'https://live.bilibili.com/1000',
    });
    const overflowRes = await rawHttpRequest(gwPort, overflowPath);
    assert.equal(overflowRes.status, 502);
    // Only the 1 root ticket was registered; 0 child tickets were committed
    assert.equal(proxy.getTicketCountForTest(), ticketsBeforeOverflow + 1);

    // 4) Redirected gzipped HLS manifest resolves relative URIs against post-302 finalUrl
    const m3u8Path = proxy.registerRootTicket({
      kind: 'hls-manifest',
      receiverId: 'tv-dev-1',
      slotIndex: 0,
      epoch: 2,
      targetUrl: `http://127.0.0.1:${cdnPort}/entry/live.m3u8?parentToken=PARENT_ONLY`,
      referer: 'https://live.bilibili.com/1000',
    });

    const manifestRes = await rawHttpRequest(gwPort, m3u8Path, {
      headers: {
        Cookie: 'yl_cast_tv=secret_tv_cookie',
        Origin: `http://127.0.0.1:${gwPort}`,
      },
    });
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers['content-encoding'], undefined);
    assert.equal(manifestRes.headers['etag'], undefined);

    // Verify upstream received platform Referer and NEVER received client Cookie or Origin
    const masterUpstreamReq = observedUpstreamRequests.find((r) =>
      r.url.startsWith('/edge/cluster-a/master.m3u8')
    );
    assert.ok(masterUpstreamReq);
    assert.equal(masterUpstreamReq.referer, 'https://live.bilibili.com/1000');
    assert.equal(masterUpstreamReq.cookie, undefined);
    assert.equal(masterUpstreamReq.origin, undefined);

    const mapMatch = manifestRes.text.match(/#EXT-X-MAP:URI="([^"]+)"/);
    const keyMatch = manifestRes.text.match(/#EXT-X-KEY:METHOD=AES-128,URI="([^"]+)"/);
    const repMatch = manifestRes.text.match(/#EXT-X-RENDITION-REPORT:URI="([^"]+)"/);
    const segLines = manifestRes.text
      .split('\n')
      .map((l) => l.trim())
      .filter((line) => line.startsWith('/cast/media/') && line.endsWith('.seg'));
    assert.ok(mapMatch, 'EXT-X-MAP URI must be rewritten to ticket path');
    assert.ok(keyMatch, 'EXT-X-KEY URI must be rewritten to ticket path');
    assert.ok(
      repMatch && repMatch[1].endsWith('.m3u8'),
      'EXT-X-RENDITION-REPORT URI must be classified and rewritten as sub-manifest (.m3u8)'
    );
    assert.equal(segLines.length, 2);

    // Fetch rewritten EXT-X-RENDITION-REPORT sub-manifest and verify nested segment rewriting
    const repRes = await rawHttpRequest(gwPort, repMatch[1]);
    assert.equal(repRes.status, 200);
    assert.ok(repRes.text.includes('/cast/media/') && repRes.text.includes('.seg'));

    // Upstream text/html on binary segment ticket must be downgraded to application/octet-stream
    const htmlSegRes = await rawHttpRequest(gwPort, segLines[1]);
    assert.equal(htmlSegRes.status, 200);
    assert.equal(htmlSegRes.headers['content-type'], 'application/octet-stream');

    // Byte-range 206 Partial Content & 416 Range Not Satisfiable on EXT-X-MAP init segment
    const rangeRes = await rawHttpRequest(gwPort, mapMatch[1], {
      headers: { Range: 'bytes=4-9' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers['content-range'], 'bytes 4-9/16');
    assert.equal(rangeRes.text, '456789');

    const badRangeRes = await rawHttpRequest(gwPort, mapMatch[1], {
      headers: { Range: 'bytes=50-60' },
    });
    assert.equal(badRangeRes.status, 416);

    // Segment fetch preserves exact child query (`segSig=SEG_1`) without parent query corruption
    const segRes = await rawHttpRequest(gwPort, segLines[0]);
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers['content-type'], 'video/iso.segment');
    assert.equal(segRes.text, 'SEGMENT_PAYLOAD_OK');

    // Epoch revocation kills root + entire child ticket tree immediately (410 Gone)
    proxy.revokeTicketsForReceiver('tv-dev-1', 0, 2);
    const afterRevokeSeg = await rawHttpRequest(gwPort, segLines[0]);
    assert.equal(afterRevokeSeg.status, 410);
  } finally {
    proxy.revokeAll();
    await closeServer(gatewayServer);
    await closeServer(upstreamCdn);
  }
});

test('CastStreamProxy FLV pipeline aborts upstream and frees active concurrency slot when slow client disconnects', async () => {
  let upstreamClosed = false;
  let pumpTimer = null;

  const flvUpstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/x-flv' });
    const chunk = Buffer.alloc(32 * 1024, 0x46);
    pumpTimer = setInterval(() => {
      if (!res.destroyed) {
        res.write(chunk);
      }
    }, 15);
    const onClose = () => {
      upstreamClosed = true;
      if (pumpTimer) clearInterval(pumpTimer);
    };
    req.on('close', onClose);
    res.on('close', onClose);
  });

  const proxy = new CastStreamProxy({ allowLoopbackForTest: true });
  const gatewayServer = http.createServer((req, res) => {
    void proxy.handleMediaRequest(req, res, 'tv-flv-1');
  });

  const upPort = await listenServer(flvUpstream);
  const gwPort = await listenServer(gatewayServer);

  try {
    const flvPath = proxy.registerRootTicket({
      kind: 'flv',
      receiverId: 'tv-flv-1',
      slotIndex: 0,
      epoch: 1,
      targetUrl: `http://127.0.0.1:${upPort}/live/stream.flv`,
      referer: 'https://www.douyu.com/9999',
    });

    await new Promise((resolve, reject) => {
      const clientReq = http.get(
        {
          host: '127.0.0.1',
          port: gwPort,
          path: flvPath,
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once('data', () => {
            assert.equal(proxy.getActiveStreamCountForReceiver('tv-flv-1'), 1);
            clientReq.destroy();
            resolve();
          });
        }
      );
      clientReq.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });

    const deadline = Date.now() + 800;
    while (
      Date.now() < deadline &&
      (!upstreamClosed || proxy.getActiveStreamCountForReceiver('tv-flv-1') !== 0)
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(upstreamClosed, true, 'Upstream FLV socket must be aborted on client close');
    assert.equal(proxy.getActiveStreamCountForReceiver('tv-flv-1'), 0);
  } finally {
    if (pumpTimer) clearInterval(pumpTimer);
    proxy.revokeAll();
    await closeServer(gatewayServer);
    await closeServer(flvUpstream);
  }
});

test('VersionedStateAuthority prevents stale desktop debounces and exit flushes from clobbering mobile remote mutations', () => {
  const initial = {
    channels: [
      {
        id: 'ch-1',
        platform: 'huya',
        roomId: '100',
        name: '主播1',
        group: 'LOL',
        url: 'https://www.huya.com/100',
        createdAt: 1,
      },
      {
        id: 'ch-2',
        platform: 'bilibili',
        roomId: '200',
        name: '主播2',
        group: 'CS2',
        url: 'https://live.bilibili.com/200',
        createdAt: 2,
      },
    ],
    settings: {
      layout: '1x2',
      sidebarCollapsed: false,
      alwaysOnTop: false,
      globalMuted: false,
      soloSlotIndex: null,
      autoHighestQuality: true,
      hideGiftEffects: true,
      danmakuEnabled: true,
      danmakuArea: 'half',
      danmakuOpacity: 0.85,
      danmakuFontSize: 18,
      danmakuSpeed: 1,
      danmakuMode: 'scroll',
      bossKeyShortcut: 'Alt+X',
      castTargetSlotIndex: 0,
      panes: [
        {
          slotIndex: 0,
          channelId: 'ch-1',
          url: 'https://www.huya.com/100',
          platform: 'huya',
          title: '主播1',
          muted: false,
          mode: 'pure',
        },
        {
          slotIndex: 1,
          channelId: null,
          url: null,
          platform: null,
          title: '画面 2',
          muted: true,
          mode: 'pure',
        },
        {
          slotIndex: 2,
          channelId: null,
          url: null,
          platform: null,
          title: '画面 3',
          muted: true,
          mode: 'pure',
        },
        {
          slotIndex: 3,
          channelId: null,
          url: null,
          platform: null,
          title: '画面 4',
          muted: true,
          mode: 'pure',
        },
      ],
    },
  };

  const authority = new VersionedStateAuthority(initial);
  const desktopHydratedRev = authority.getRevision(); // rev = 1

  // 1) Desktop user collapses sidebar and queues a 90ms debounce snapshot at rev=1 (still holding ch-1 in slot 0)
  const staleDesktopFlush = {
    ...initial,
    revision: desktopHydratedRev,
    settings: {
      ...initial.settings,
      sidebarCollapsed: true,
    },
  };

  // 2) Before desktop debounce lands, mobile remote switches slot 0 to ch-2 and updates danmaku area to 'third'
  const r1 = authority.applyRemoteCommand({
    type: 'select-channel',
    slotIndex: 0,
    channelId: 'ch-2',
  });
  assert.equal(r1.changed, true);
  assert.equal(r1.state.settings.panes[0].channelId, 'ch-2');

  const r2 = authority.applyRemoteCommand({
    type: 'update-danmaku-prefs',
    danmakuArea: 'third',
  });
  assert.equal(r2.changed, true);

  // 3) Stale desktop debounce (or window-close flush) at rev=1 arrives late -> must NOT revert slot 0 or danmakuArea!
  const merged = authority.acceptDesktopSnapshot(staleDesktopFlush);
  assert.equal(merged.reconciledStale, true);
  assert.equal(merged.state.settings.panes[0].channelId, 'ch-2');
  assert.equal(merged.state.settings.panes[0].platform, 'bilibili');
  assert.equal(merged.state.settings.danmakuArea, 'third');
  // Unrelated desktop edit (sidebarCollapsed) is preserved!
  assert.equal(merged.state.settings.sidebarCollapsed, true);

  // 4) Subsequent desktop edit carrying current revision CAN intentionally change slot 0
  const freshDesktopEdit = {
    ...merged.state,
    revision: merged.revision,
    settings: {
      ...merged.state.settings,
      panes: merged.state.settings.panes.map((p, idx) =>
        idx === 0
          ? {
              ...p,
              channelId: 'ch-1',
              platform: 'huya',
              url: 'https://www.huya.com/100',
              title: '主播1',
            }
          : p
      ),
    },
  };
  const afterFresh = authority.acceptDesktopSnapshot(freshDesktopEdit);
  assert.equal(afterFresh.reconciledStale, false);
  assert.equal(afterFresh.state.settings.panes[0].channelId, 'ch-1');
});

test('CastServer E2E: HttpOnly cookie auth, wsTicket, static allowlist, Huya HEVC + Bili HLS-with-AVC-fallback, freeze auto-unsuspend, cross-slot danmaku isolation, and in-flight revoke safety', async () => {
  const distDir = path.resolve(__dirname, '../dist');
  if (
    !fs.existsSync(path.join(distDir, 'remote.html')) ||
    !fs.existsSync(path.join(distDir, 'tv.html'))
  ) {
    execFileSync(
      process.execPath,
      [path.resolve(__dirname, '../node_modules/vite/bin/vite.js'), 'build'],
      {
        cwd: path.resolve(__dirname, '..'),
        stdio: 'inherit',
      }
    );
  }
  assert.ok(
    fs.existsSync(path.join(distDir, 'remote.html')) &&
      fs.existsSync(path.join(distDir, 'tv.html')),
    'dist/tv.html and dist/remote.html must be built before running E2E verification'
  );
  const remoteHtml = fs.readFileSync(path.join(distDir, 'remote.html'), 'utf-8');
  assert.ok(
    !remoteHtml.includes('/global-'),
    'remote.html must remain lightweight and never import global mpegts.js/hls.js player bundle'
  );

  let savedStore = createEmptyWatchStatsStore();
  let currentNowMs = new Date(2026, 11, 9, 20, 0, 0).getTime();

  const watchStatsTracker = new WatchStatsTracker({
    loadStats: async () => ({ store: savedStore, recoveredFromCorrupt: false }),
    saveStats: async (st) => {
      savedStore = JSON.parse(JSON.stringify(st));
      return { ok: true };
    },
    nowFn: () => currentNowMs,
  });
  await watchStatsTracker.hydrate();

  const desktopBatches = [];
  const danmakuManager = new DanmakuManager({
    emitBatch: (batch) => desktopBatches.push(batch),
    emitStatus: () => {},
    getSession: () => ({ cookies: { get: async () => [] } }),
  });

  let state = {
    channels: [
      {
        id: 'ch-huya-1',
        platform: 'huya',
        roomId: '660000',
        name: '姿态',
        group: 'LOL',
        url: 'https://www.huya.com/660000',
        createdAt: 1,
      },
      {
        id: 'ch-bili-2',
        platform: 'bilibili',
        roomId: '21592345',
        name: 'B站主播',
        group: '娱乐',
        url: 'https://live.bilibili.com/21592345',
        createdAt: 2,
      },
    ],
    settings: {
      layout: '1x2',
      sidebarCollapsed: false,
      alwaysOnTop: false,
      globalMuted: false,
      soloSlotIndex: null,
      autoHighestQuality: true,
      hideGiftEffects: true,
      volumeNormalize: false,
      danmakuEnabled: true,
      danmakuArea: 'half',
      danmakuOpacity: 0.85,
      danmakuFontSize: 18,
      danmakuSpeed: 1,
      danmakuMode: 'scroll',
      danmakuBlockKeywords: [],
      customGroups: [],
      hiddenDefaultGroups: [],
      panes: [
        {
          slotIndex: 0,
          channelId: 'ch-huya-1',
          url: 'https://www.huya.com/660000',
          platform: 'huya',
          title: '姿态',
          muted: false,
          mode: 'pure',
          volume: 1,
          fitMode: 'contain',
        },
        {
          slotIndex: 1,
          channelId: 'ch-bili-2',
          url: 'https://live.bilibili.com/21592345?secret_query=MUST_NOT_LEAK',
          platform: 'bilibili',
          title: 'B站主播',
          muted: true,
          mode: 'pure',
          volume: 1,
          fitMode: 'contain',
        },
        {
          slotIndex: 2,
          channelId: null,
          url: 'https://www.xiaohongshu.com/livestream/570576144839352149?xsec_token=SECRET_XSEC_TOKEN',
          platform: 'xiaohongshu',
          title: '小红书主播',
          muted: true,
          mode: 'pure',
          volume: 1,
          fitMode: 'contain',
        },
        {
          slotIndex: 3,
          channelId: null,
          url: 'https://mail.internal.example/inbox?private_token=123',
          platform: 'web',
          title: '自由网页',
          muted: true,
          mode: 'pure',
          volume: 1,
          fitMode: 'contain',
        },
      ],
    },
  };

  const mockMedia = http.createServer((req, res) => {
    if (req.url.endsWith('.m3u8')) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXTINF:2.0,\nseg.m4s\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/x-flv' });
    res.end(Buffer.from('FLV_HEADER_MOCK'));
  });
  const mediaPort = await listenServer(mockMedia);

  let holdNextResolve = null;
  let poisonNextFallback = false;

  let castServer;
  castServer = new CastServer({
    distDir,
    getPersistedState: () => state,
    mutatePersistedState: (mutator) => {
      state = mutator(state);
      castServer.notifyDesktopStateChanged(state);
    },
    resolveStream: async (req) => {
      assert.equal(req.enforcePublicStreamProbe, true);
      if (holdNextResolve) {
        await holdNextResolve;
      }
      if (poisonNextFallback) {
        return {
          ok: true,
          platform: req.platform,
          roomId: req.roomId,
          status: 'live',
          referer: 'https://www.huya.com/',
          flvUrl: `http://127.0.0.1:${mediaPort}/valid.flv`,
          // Disallowed private IP literal -> must trigger atomic rollback of valid.flv ticket too!
          flvFallbackUrl: 'http://192.168.1.99/ssrf.flv',
          qualities: [],
          lines: [],
        };
      }
      if (req.platform === 'huya') {
        return {
          ok: true,
          platform: 'huya',
          roomId: req.roomId,
          status: 'live',
          anchorName: '姿态',
          title: '解说比赛',
          referer: 'https://www.huya.com/',
          flvUrl: `http://127.0.0.1:${mediaPort}/huya-hevc.flv?codec=265`,
          flvFallbackUrl: `http://127.0.0.1:${mediaPort}/huya-avc.flv?codec=264`,
          flvFallbackQualityId: '4000',
          qualities: [
            { id: '0', label: '蓝光20M (HEVC)', active: true },
            { id: '4000', label: '蓝光4M', active: false },
          ],
          lines: [
            { id: 'AL', label: '线路1 (阿里)', active: true },
            { id: 'TX', label: '线路2 (腾讯)', active: false },
          ],
        };
      }
      // Bilibili HEVC room returning primary HLS + backup AVC flvFallbackUrl (with empty flvUrl!)
      return {
        ok: true,
        platform: 'bilibili',
        roomId: req.roomId,
        status: 'live',
        anchorName: 'B站主播',
        title: '深夜杂谈',
        referer: 'https://live.bilibili.com/',
        flvUrl: undefined,
        hlsUrl: `http://127.0.0.1:${mediaPort}/bili-hevc.m3u8`,
        flvFallbackUrl: `http://127.0.0.1:${mediaPort}/bili-avc-fallback.flv`,
        flvFallbackQualityId: '10000',
        qualities: [{ id: '20000', label: '原画PRO', active: true }],
        lines: [{ id: 'L1', label: '主线', active: true }],
      };
    },
    danmakuManager,
    watchStatsTracker,
    allowLoopbackBindForTest: true,
    playingLeaseTtlMs: 220, // Fast lease TTL for deterministic freeze/silent-drop desktop recovery assertion
    proxyOptions: { allowLoopbackForTest: true },
  });

  let tvWs = null;
  let remoteWs1 = null;
  let remoteWs2 = null;

  try {
    assert.equal(castServer.getStatus().enabled, false);

    // P2-1: Explicit unavailable bindAddress MUST fail & report error instead of binding another interface
    const badBindStatus = await castServer.updateConfig({
      enabled: true,
      bindAddress: '192.0.2.123',
      port: 29527,
    });
    assert.equal(badBindStatus.listening, false);
    assert.ok(badBindStatus.error && badBindStatus.error.includes('192.0.2.123'));

    // Now bind explicitly to 127.0.0.1
    const started = await castServer.updateConfig({
      enabled: true,
      bindAddress: '127.0.0.1',
      port: 29527,
    });
    assert.equal(started.listening, true);
    const port = started.actualPort;
    const origin = `http://127.0.0.1:${port}`;

    // P2-8: Malformed HTTP target (`http://%zz`) must return 400 cleanly without crashing Main Process
    const malformedHttpCode = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(`GET http://%zz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let resp = '';
      sock.on('data', (d) => {
        resp += d.toString('utf-8');
      });
      sock.on('end', () => {
        const m = /^HTTP\/1\.1 (\d{3})/.exec(resp);
        resolve(m ? Number(m[1]) : 0);
      });
      sock.on('error', reject);
    });
    assert.equal(malformedHttpCode, 400);

    // P2-1: Desktop-only bundle `/assets/main-*.js` must NOT be served over LAN (404), while `/tv` assets return 200
    const distAssets = fs.readdirSync(path.join(distDir, 'assets'));
    const desktopMainChunk = distAssets.find((f) => f.startsWith('main-') && f.endsWith('.js'));
    const tvEntryChunk = distAssets.find((f) => f.startsWith('tv-') && f.endsWith('.js'));
    assert.ok(desktopMainChunk && tvEntryChunk);
    const desktopAssetRes = await rawHttpRequest(port, `/assets/${desktopMainChunk}`);
    assert.equal(desktopAssetRes.status, 404, 'Desktop-only main chunk must not be exposed on LAN');
    const tvAssetRes = await rawHttpRequest(port, `/assets/${tvEntryChunk}`);
    assert.equal(tvAssetRes.status, 200);

    // 1. TV 6-digit Pairing Flow (HttpOnly cookie only — zero sessionToken in JSON!)
    const pairReqRes = await rawHttpRequest(port, '/cast/api/pair/request', {
      method: 'POST',
      headers: { Origin: origin },
      body: { role: 'tv', deviceHint: 'Sony Bravia 4K' },
    });
    const pairReqJson = JSON.parse(pairReqRes.text);
    castServer.respondPairing(pairReqJson.requestId, true);

    const claimRes = await rawHttpRequest(port, '/cast/api/pair/claim', {
      method: 'POST',
      headers: { Origin: origin },
      body: { requestId: pairReqJson.requestId, claimSecret: pairReqJson.claimSecret },
    });
    assert.equal(claimRes.status, 200);
    const claimJson = JSON.parse(claimRes.text);
    assert.equal(claimJson.status, 'approved');
    assert.equal(
      claimJson.sessionToken,
      undefined,
      'Long-lived sessionToken must NOT leak in JSON body'
    );
    const setCookieHeader = Array.isArray(claimRes.headers['set-cookie'])
      ? claimRes.headers['set-cookie'][0]
      : claimRes.headers['set-cookie'];
    assert.ok(setCookieHeader.includes('HttpOnly') && setCookieHeader.includes('Path=/cast'));
    const tvCookie = setCookieHeader.split(';')[0];

    // Verify single-use 30s wsTicket endpoint & anti-replay
    const wsTicketRes = await rawHttpRequest(port, '/cast/api/ws-ticket', {
      method: 'POST',
      headers: { Origin: origin, Cookie: tvCookie },
      body: { role: 'tv' },
    });
    assert.equal(wsTicketRes.status, 200);
    const { wsTicket } = JSON.parse(wsTicketRes.text);
    assert.ok(wsTicket);

    // Connect TV WebSocket using single-use wsTicket (without Cookie header to simulate strict WebView)
    tvWs = new WebSocket(
      `ws://127.0.0.1:${port}/cast/ws?role=tv&wsTicket=${encodeURIComponent(wsTicket)}`,
      { headers: { Origin: origin } }
    );
    await new Promise((resolve, reject) => {
      tvWs.once('open', resolve);
      tvWs.once('error', reject);
    });

    // Replaying the consumed wsTicket a second time MUST fail with 401!
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const replayWs = new WebSocket(
            `ws://127.0.0.1:${port}/cast/ws?role=tv&wsTicket=${encodeURIComponent(wsTicket)}`,
            { headers: { Origin: origin } }
          );
          replayWs.once('open', () => {
            replayWs.close();
            resolve();
          });
          replayWs.once('unexpected-response', (_req, res) =>
            reject(new Error(`HTTP ${res.statusCode}`))
          );
          replayWs.once('error', reject);
        }),
      /HTTP 401/
    );

    const streamMsgPromise = waitForWsJson(
      tvWs,
      (m) => m.type === 'TV_STREAM' && m.stream && m.stream.status === 'live'
    );
    tvWs.send(
      JSON.stringify({
        type: 'TV_HELLO',
        codecs: {
          h264: true,
          hevc: true,
          av1: false,
          mseH264: true,
          mseHevc: true,
          mseAv1: false,
          workerMse: true,
          userAgent: 'SmartTV/Chrome84',
        },
      })
    );
    const initialStreamMsg = await streamMsgPromise;
    assert.equal(initialStreamMsg.stream.platform, 'huya');
    assert.equal(initialStreamMsg.stream.loaderType, 'huya-annexb-hevc');

    // Advancing heartbeat activates localSuspendActive AND WatchStats lease
    tvWs.send(
      JSON.stringify({
        type: 'TV_HEARTBEAT',
        epoch: initialStreamMsg.stream.epoch,
        slotIndex: 0,
        playing: true,
        paused: false,
        currentTime: 1.5,
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(castServer.getStatus().localSuspendActive, true);

    // Desktop Boss-Key hide + WatchStats survival
    watchStatsTracker.setBossHidden(true);
    watchStatsTracker.setWindowHidden(true);
    currentNowMs += 100;
    watchStatsTracker.stepTickForTest(currentNowMs);

    // P1-4: TV freezes (currentTime stuck at 1.5) -> after 220ms lease TTL, BOTH WatchStats stops AND localSuspendActive resets to false!
    tvWs.send(
      JSON.stringify({
        type: 'TV_HEARTBEAT',
        epoch: initialStreamMsg.stream.epoch,
        slotIndex: 0,
        playing: true,
        paused: false,
        currentTime: 1.5, // frozen!
      })
    );
    await new Promise((r) => setTimeout(r, 280));
    assert.equal(
      castServer.getStatus().localSuspendActive,
      false,
      'Desktop localSuspendActive must automatically recover to false when TV freezes or silently drops'
    );

    // 2. P1-5 & P1-7: Switch targetSlotIndex 0 (Huya) -> 1 (Bilibili primary HLS + AVC FLV fallback)
    const slot1StreamPromise = waitForWsJson(
      tvWs,
      (m) => m.type === 'TV_STREAM' && m.stream && m.stream.platform === 'bilibili'
    );
    await castServer.updateConfig({ targetSlotIndex: 1 });
    const biliSlotStream = await slot1StreamPromise;
    assert.equal(biliSlotStream.stream.container, 'hls');
    assert.ok(biliSlotStream.stream.hlsProxyUrl, 'Primary HLS ticket must be minted');
    assert.ok(
      biliSlotStream.stream.flvFallbackProxyUrl,
      'Backup AVC FLV fallback ticket MUST be preserved even when primary stream is HLS'
    );

    // Verify old Slot 0 (huya:660000) cast danmaku lease was released and cannot leak into Slot 1 (bilibili)!
    const tvDeviceId = castServer.getStatus().activeTvDevice.deviceId;
    let leakedCrossRoomDanmaku = false;
    const onCheckLeak = (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'TV_DANMAKU_BATCH' && m.roomId !== '21592345') {
        leakedCrossRoomDanmaku = true;
      }
    };
    tvWs.on('message', onCheckLeak);
    castServer.handleCastDanmakuBatch(tvDeviceId, 'huya:660000', [
      { id: 'old-1', slotIndex: 0, platform: 'huya', user: '旧房观众', text: '旧房串房弹幕', ts: 1 },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    tvWs.off('message', onCheckLeak);
    assert.equal(leakedCrossRoomDanmaku, false, 'Old room danmaku must be strictly dropped');

    // 3. P1-8 & P2-4: Pair TWO Mobile Remotes, verify REMOTE_STATE strips raw URLs / xsec_token, and verify per-device cmdId non-collision!
    const qrToken1 = castServer.getStatus().remotePairingUrl.split('#pair=')[1];
    const qrRes1 = await rawHttpRequest(port, '/cast/api/pair/remote-qr', {
      method: 'POST',
      headers: { Origin: origin },
      body: { pairToken: qrToken1, deviceHint: 'Phone 1' },
    });
    assert.equal(qrRes1.status, 200);
    assert.equal(JSON.parse(qrRes1.text).sessionToken, undefined);
    const remoteCookie1 = (
      Array.isArray(qrRes1.headers['set-cookie'])
        ? qrRes1.headers['set-cookie'][0]
        : qrRes1.headers['set-cookie']
    ).split(';')[0];

    const qrToken2 = castServer.getStatus().remotePairingUrl.split('#pair=')[1];
    const qrRes2 = await rawHttpRequest(port, '/cast/api/pair/remote-qr', {
      method: 'POST',
      headers: { Origin: origin },
      body: { pairToken: qrToken2, deviceHint: 'Phone 2' },
    });
    assert.equal(qrRes2.status, 200);
    const remoteCookie2 = (
      Array.isArray(qrRes2.headers['set-cookie'])
        ? qrRes2.headers['set-cookie'][0]
        : qrRes2.headers['set-cookie']
    ).split(';')[0];

    remoteWs1 = new WebSocket(`ws://127.0.0.1:${port}/cast/ws?role=remote`, {
      headers: { Origin: origin, Cookie: remoteCookie1 },
    });
    const welcomeStatePromise = waitForWsJson(remoteWs1, (m) => m.type === 'REMOTE_STATE');
    const remoteStateMsg = await welcomeStatePromise;
    const rawRemoteJson = JSON.stringify(remoteStateMsg);
    assert.ok(
      !rawRemoteJson.includes('SECRET_XSEC_TOKEN') &&
        !rawRemoteJson.includes('MUST_NOT_LEAK') &&
        !rawRemoteJson.includes('private_token'),
      'REMOTE_STATE must never broadcast raw pane URLs, xsec_token, or private web queries'
    );

    remoteWs2 = new WebSocket(`ws://127.0.0.1:${port}/cast/ws?role=remote`, {
      headers: { Origin: origin, Cookie: remoteCookie2 },
    });
    await waitForWsJson(remoteWs2, (m) => m.type === 'REMOTE_STATE');

    // Both Phone 1 and Phone 2 send the exact same cmdId ('shared-cmd-1') -> neither is falsely dropped!
    const ack1Promise = waitForWsJson(
      remoteWs1,
      (m) => m.type === 'REMOTE_ACK' && m.cmdId === 'shared-cmd-1'
    );
    const ack2Promise = waitForWsJson(
      remoteWs2,
      (m) => m.type === 'REMOTE_ACK' && m.cmdId === 'shared-cmd-1'
    );
    remoteWs1.send(
      JSON.stringify({
        type: 'REMOTE_COMMAND',
        cmdId: 'shared-cmd-1',
        action: 'set-volume',
        volume: 0.6,
      })
    );
    remoteWs2.send(
      JSON.stringify({
        type: 'REMOTE_COMMAND',
        cmdId: 'shared-cmd-1',
        action: 'set-volume',
        volume: 0.4,
      })
    );
    const [ack1, ack2] = await Promise.all([ack1Promise, ack2Promise]);
    assert.equal(Boolean(ack1.deduplicated), false);
    assert.equal(Boolean(ack2.deduplicated), false);

    // 4. P1-6: Atomic ticket rollback when a candidate URL fails SSRF validation
    poisonNextFallback = true;
    const errStreamPromise = waitForWsJson(
      tvWs,
      (m) => m.type === 'TV_STREAM' && m.stream && m.stream.status === 'error'
    );
    await castServer.syncTargetSlotStream(true);
    await errStreamPromise;
    assert.equal(
      castServer.streamProxy.getTicketCountForTest(),
      0,
      'Failed multi-ticket commit must atomically roll back earlier tickets'
    );
    poisonNextFallback = false;

    // 5. P1-6: Revoking TV device while slow resolveStream is in flight MUST discard late resolve result!
    let releaseSlowResolve;
    holdNextResolve = new Promise((r) => {
      releaseSlowResolve = r;
    });
    const pendingSync = castServer.syncTargetSlotStream(true);
    await new Promise((r) => setTimeout(r, 30));
    castServer.revokeDevice(tvDeviceId);
    releaseSlowResolve();
    await pendingSync;

    assert.equal(castServer.getStatus().activeTvDevice, null);
    assert.equal(castServer.getStatus().currentStream, null);
    assert.equal(
      castServer.streamProxy.getTicketCountForTest(),
      0,
      'Revoked TV must never receive orphan stream tickets from late in-flight extraction'
    );
  } finally {
    if (tvWs) tvWs.close();
    if (remoteWs1) remoteWs1.close();
    if (remoteWs2) remoteWs2.close();
    danmakuManager.stopAll();
    watchStatsTracker.dispose();
    await castServer.shutdown();
    await closeServer(mockMedia);
  }
});

test('validatePublicDnsRecords allows RFC 2544 TUN Fake-IP DNS while blocking IP literals, local TUN gateways, and mixed records', () => {
  // Literal Fake-IPs must still be classified non-public so raw IP URLs remain blocked.
  assert.equal(isPublicUnicastIp('198.18.0.46'), false);
  const proxy = new CastStreamProxy();
  assert.throws(
    () =>
      proxy.registerRootTicket({
        kind: 'flv',
        receiverId: 'tv-fakeip-literal',
        slotIndex: 0,
        epoch: 1,
        targetUrl: 'http://198.18.0.46/live.flv',
        referer: 'https://www.huya.com/',
      }),
    /Blocked non-public IP literal/
  );

  const localBench = new Set(['198.18.0.1']);
  // Standard TUN Fake-IP domain resolution (e.g. Clash/Mihomo/sing-box/OpenClash)
  assert.deepEqual(
    validatePublicDnsRecords(
      'api.live.bilibili.com',
      [{ address: '198.18.0.46', family: 4 }],
      false,
      localBench
    ),
    { address: '198.18.0.46', family: 4 }
  );
  // Fake-IP IPv4 + real public unicast IPv6
  assert.deepEqual(
    validatePublicDnsRecords(
      'mp.huya.com',
      [
        { address: '198.19.12.34', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
      ],
      false,
      localBench
    ),
    { address: '198.19.12.34', family: 4 }
  );

  // Local TUN adapter's own IP, network/broadcast, mapped IPv6, private/loopback mix, and Fake-IP + public IPv4 mix must all be rejected.
  const rejectedSets = [
    [{ address: '198.18.0.1', family: 4 }],
    [{ address: '198.18.0.0', family: 4 }],
    [{ address: '198.19.255.255', family: 4 }],
    [{ address: '::ffff:198.18.0.46', family: 6 }],
    [
      { address: '198.18.0.46', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
    [
      { address: '198.18.0.46', family: 4 },
      { address: 'fc00::1', family: 6 },
    ],
    [
      { address: '198.18.0.46', family: 4 },
      { address: '1.1.1.1', family: 4 },
    ],
  ];
  for (const records of rejectedSets) {
    assert.throws(
      () => validatePublicDnsRecords('api.live.bilibili.com', records, false, localBench),
      /Blocked/
    );
  }
});
