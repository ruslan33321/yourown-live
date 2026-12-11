const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');

const {
  decodeDouyuFrameWithSc,
  decodeBilibiliPacketWithSc,
  decodeHuyaFrameWithSc,
  decodeHuyaMessageBoardWupResponse,
  encodeHuyaMessageBoardWupRequest,
  parseBilibiliSuperChatListResponse,
  tarsReadFieldsExtended,
} = require('../dist-electron/main/superchat-decoder.js');

const {
  MAX_ROOM_SUPER_CHAT_TOMBSTONES,
  applySuperChatEvent,
  applySuperChatSnapshot,
  clearRendererSuperChatCursor,
  createEmptyRendererSuperChatState,
  formatSuperChatPriceLabel,
  getVisibleRendererSuperChats,
  normalizeSuperChatText,
  resolveSuperChatPalette,
} = require('../dist-electron/shared/superchat.js');

const { DanmakuManager } = require('../dist-electron/main/danmaku-manager.js');

function packDouyuStt(bodyStr) {
  const body = Buffer.from(`${bodyStr}\0`, 'utf-8');
  const len = body.length + 8;
  const buf = Buffer.allocUnsafe(12 + body.length);
  buf.writeUInt32LE(len, 0);
  buf.writeUInt32LE(len, 4);
  buf.writeUInt16LE(689, 8);
  buf.writeUInt16LE(0, 10);
  body.copy(buf, 12);
  return buf;
}

function packBili(op, body, ver = 1) {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16 + body.length, 0);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(ver, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, body]);
}

function tarsHead(type, tag) {
  return tag < 15 ? Buffer.from([(tag << 4) | (type & 0x0f)]) : Buffer.from([(15 << 4) | (type & 0x0f), tag]);
}

function tarsInt(tag, val) {
  const big = BigInt(val);
  if (big === 0n) return tarsHead(12, tag);
  if (big >= -128n && big <= 127n) {
    const b = Buffer.alloc(1);
    b.writeInt8(Number(big));
    return Buffer.concat([tarsHead(0, tag), b]);
  }
  if (big >= -32768n && big <= 32767n) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(Number(big));
    return Buffer.concat([tarsHead(1, tag), b]);
  }
  if (big >= -2147483648n && big <= 2147483647n) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Number(big));
    return Buffer.concat([tarsHead(2, tag), b]);
  }
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(big);
  return Buffer.concat([tarsHead(3, tag), b]);
}

function tarsStr(tag, str) {
  const sb = Buffer.from(str, 'utf-8');
  if (sb.length < 256) {
    return Buffer.concat([tarsHead(6, tag), Buffer.from([sb.length]), sb]);
  }
  const lb = Buffer.alloc(4);
  lb.writeUInt32BE(sb.length);
  return Buffer.concat([tarsHead(7, tag), lb, sb]);
}

function tarsBytes(tag, buf) {
  return Buffer.concat([tarsHead(13, tag), Buffer.from([0]), tarsInt(0, buf.length), buf]);
}

function tarsStruct(tag, body) {
  return Buffer.concat([tarsHead(10, tag), body, tarsHead(11, 0)]);
}

function tarsList(tag, itemBuffers) {
  return Buffer.concat([tarsHead(9, tag), tarsInt(0, itemBuffers.length), ...itemBuffers]);
}

test('Douyu decoder extracts nested comm_chatmsg, decimal cprice, and double-escaped voice_trlt list', () => {
  const nestedChat = 'nn@A=斗鱼老哥@Stxt@A=恭喜夺冠@AS666@Scid@A=9001@Suid@A=456@S';
  const pkt1 = packDouyuStt(
    `type@=comm_chatmsg/now@=1700000000000/cet@=120/cprice@=990/chatmsg@=${nestedChat}/`
  );
  const escapeStt = (s) => s.replace(/@/g, '@A').replace(/\//g, '@S');
  const voiceItemInner =
    'id@=vt77/un@=语音水友/content@=支持主播/realPrice@=5000/acptime@=1700000010/etime@=1700000130/';
  const voiceListEncoded = escapeStt(`${escapeStt(voiceItemInner)}/`);
  const pkt2 = packDouyuStt(`type@=voice_trlt/list@=${voiceListEncoded}/`);
  const pkt3 = packDouyuStt('type@=chatmsg/nn@=路人/txt@=普通弹幕/col@=2/uid@=123/');

  const res = decodeDouyuFrameWithSc(Buffer.concat([pkt1, pkt2, pkt3]), 1700000000000);
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].text, '普通弹幕');
  assert.equal(res.messages[0].color, '#38bdf8');
  assert.equal(res.messages[0].uid, '123');

  assert.equal(res.superChats.length, 2);
  assert.equal(res.superChats[0].id, 'douyu:9001');
  assert.equal(res.superChats[0].user, '斗鱼老哥');
  assert.equal(res.superChats[0].text, '恭喜夺冠/666');
  assert.equal(res.superChats[0].price, 9.9);
  assert.equal(res.superChats[0].durationSec, 120);
  assert.equal(res.superChats[0].uid, '456');

  assert.equal(res.superChats[1].id, 'douyu:vt:vt77');
  assert.equal(res.superChats[1].user, '语音水友');
  assert.equal(res.superChats[1].text, '支持主播');
  assert.equal(res.superChats[1].price, 50);
  assert.equal(res.superChats[1].durationSec, 120);
});

test('Bilibili decoder handles Brotli SC, _JPN precedence, _DELETE, and HTTP snapshot list', async () => {
  const scOrig = Buffer.from(
    JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE',
      data: {
        id: 778899,
        uid: 789,
        message: '长醒目留言'.repeat(30),
        price: 100,
        time: 300,
        start_time: 1700000000,
        end_time: 1700000300,
        background_bottom_color: '#E2B52B',
        user_info: { uname: '阿B观众' },
      },
    })
  );
  const scJpn = Buffer.from(
    JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE_JPN',
      data: {
        id: 778899,
        message: '翻訳テスト',
        price: 100,
        time: 300,
        user_info: { uname: '阿B观众' },
      },
    })
  );
  const scDel = Buffer.from(
    JSON.stringify({
      cmd: 'SUPER_CHAT_MESSAGE_DELETE',
      data: { ids: [778899, '889900'] },
    })
  );

  const chat = Buffer.from(JSON.stringify({ cmd: 'DANMU_MSG', info: [[], '普通弹幕', [123, '观众']] }));
  const inner = Buffer.concat([packBili(5, scOrig), packBili(5, scJpn), packBili(5, scDel), packBili(5, chat)]);
  const brotliBody = zlib.brotliCompressSync(inner);
  const outer = packBili(5, brotliBody, 3);

  const res = await decodeBilibiliPacketWithSc(outer, 1700000005000);
  assert.equal(res.superChats.length, 2);
  assert.equal(res.superChats[0].id, 'bili:778899');
  assert.equal(res.superChats[0].text.length, 150);
  assert.equal(res.superChats[0].isJpn, false);
  assert.equal(res.superChats[0].uid, 789);
  assert.equal(res.messages[0].uid, 123);
  assert.equal(res.superChats[1].isJpn, true);
  assert.deepEqual(res.deletedSuperChatIds, ['bili:778899', 'bili:889900']);

  const listItems = parseBilibiliSuperChatListResponse({
    code: 0,
    data: {
      list: [
        {
          id: 555,
          message: '进房补拉SC',
          price: 30,
          time: 60,
          start_time: 1700000000,
          end_time: 1700000060,
          user_info: { uname: '老粉' },
        },
      ],
    },
  });
  assert.equal(listItems.length, 1);
  assert.equal(listItems[0].id, 'bili:555');
  assert.equal(listItems[0].price, 30);
});

test('Huya decoder parses exact protocol cmd=22 (HYPushMessageV2 tag 0=groupId, tag 1=items[tag 0=uri, tag 1=msg]), cmd=7 zlib, and 2001314 refresh hint', async () => {
  // 1. cmd=22 batch with uri=1400 + uri=2001314 panel
  const dmNotice = Buffer.concat([
    tarsStruct(0, tarsStr(2, '虎牙普通观众')),
    tarsStr(3, '这波操作秀'),
    tarsStruct(6, tarsInt(0, 0x38bdf8)),
  ]);
  const msgItemDm = tarsStruct(
    0,
    Buffer.concat([tarsInt(0, 1400), tarsBytes(1, dmNotice), tarsInt(2, 1001)])
  );

  const boardItem1 = tarsStruct(
    0,
    Buffer.concat([
      tarsStruct(0, tarsStr(1, '虎牙大哥')),
      tarsStr(1, '虎牙付费醒目留言'),
      tarsInt(2, 100),
      tarsInt(4, 180),
      tarsInt(5, 150),
      tarsInt(9, 9876543210123n),
    ])
  );
  const boardItem2 = tarsStruct(
    0,
    Buffer.concat([
      tarsStruct(0, tarsStr(1, '虎牙小哥')),
      tarsStr(1, '分转元价格兜底'),
      tarsInt(2, 0),
      tarsInt(4, 60),
      tarsInt(5, 45),
      tarsInt(9, 9876543210124n),
      tarsInt(12, 1990),
    ])
  );
  const panel = tarsList(1, [boardItem1, boardItem2]);
  const msgItemSc = tarsStruct(
    0,
    Buffer.concat([tarsInt(0, 2001314), tarsBytes(1, panel), tarsInt(2, 1002)])
  );

  const pushV2 = Buffer.concat([tarsStr(0, 'live:333393123'), tarsList(1, [msgItemDm, msgItemSc])]);
  const outerV2 = Buffer.concat([tarsInt(0, 22), tarsBytes(1, pushV2)]);

  const resV2 = await decodeHuyaFrameWithSc(outerV2, 1700000000000);
  assert.equal(resV2.messages.length, 1);
  assert.equal(resV2.messages[0].user, '虎牙普通观众');
  assert.equal(resV2.messages[0].text, '这波操作秀');

  assert.equal(resV2.superChats.length, 2);
  assert.equal(resV2.superChats[0].id, 'huya:9876543210123');
  assert.equal(resV2.superChats[0].user, '虎牙大哥');
  assert.equal(resV2.superChats[0].price, 100);
  assert.equal(resV2.superChats[0].durationSec, 180);
  assert.equal(resV2.superChats[0].expiresAt, 1700000000000 + 150 * 1000);
  assert.equal(resV2.superChats[1].id, 'huya:9876543210124');
  assert.equal(resV2.superChats[1].price, 19.9);

  // 2. cmd=7 zlib-compressed uri=2001314 notification-only payload (no tag 1 list -> refresh hint)
  const notifyPayload = zlib.deflateSync(tarsInt(0, 1));
  const pushV1 = Buffer.concat([tarsInt(1, 2001314), tarsBytes(2, notifyPayload), tarsInt(3, 1)]);
  const outerV1 = Buffer.concat([tarsInt(0, 7), tarsBytes(1, pushV1)]);
  const resNotify = await decodeHuyaFrameWithSc(outerV1, 1700000000000);
  assert.equal(resNotify.superChats.length, 0);
  assert.equal(resNotify.huyaBoardRefreshHint, true);

  // 3. Truncated Tars list (declares 2 items, supplies 1) must be rejected cleanly
  const truncatedList = Buffer.concat([tarsHead(9, 1), tarsInt(0, 2), boardItem1]);
  const parsedTrunc = tarsReadFieldsExtended(truncatedList);
  assert.equal(parsedTrunc.has(1), false);

  // 4. Huya WUP request/response codec for getHeadLineMessageBoard
  const wupReq = encodeHuyaMessageBoardWupRequest('333393123');
  assert.equal(wupReq.readUInt32BE(0), wupReq.length);
  const rspStruct = tarsStruct(0, tarsStruct(1, panel));
  const wupMap = Buffer.concat([tarsHead(8, 0), tarsInt(0, 1), tarsStr(0, 'tRsp'), tarsBytes(1, rspStruct)]);
  const wupPkt = Buffer.concat([tarsInt(1, 3), tarsBytes(7, wupMap)]);
  const wupFrame = Buffer.alloc(4 + wupPkt.length);
  wupFrame.writeUInt32BE(wupFrame.length, 0);
  wupPkt.copy(wupFrame, 4);
  const wupItems = decodeHuyaMessageBoardWupResponse(wupFrame, 1700000000000);
  assert.equal(wupItems.length, 2);
  assert.equal(wupItems[0].id, 'huya:9876543210123');
  assert.equal(wupItems[0].price, 100);
  assert.equal(wupItems[1].price, 19.9);
});

test('DanmakuManager: same-batch add+delete convergence, tombstone cap, alias room broadcast, hide/restore resync, and flood safety', async () => {
  const desktopBatches = [];
  const scEvents = [];
  const castBatches = [];

  const manager = new DanmakuManager({
    emitBatch: (batch) => desktopBatches.push(batch),
    emitSuperChat: (ev) => scEvents.push(ev),
    emitCastBatch: (receiver, roomKey, batch) => castBatches.push({ receiver, roomKey, batch }),
  });

  const lease0 = { leaseId: 'desktop:slot-0', kind: 'desktop', slotIndex: 0 };
  const lease1 = { leaseId: 'desktop:slot-1', kind: 'desktop', slotIndex: 1 };
  const castLease = { leaseId: 'cast:tv-1', kind: 'cast', slotIndex: 0, receiverId: 'tv-1' };

  // Two separate room entries (short ID '6' on slot 0 + TV, long ID '21452505' on slot 1) sharing canonical room!
  const roomShort = {
    roomKey: 'bilibili:6',
    canonicalRoomKey: 'bilibili:21452505',
    platform: 'bilibili',
    roomId: '6',
    realRoomId: '21452505',
    token: 1,
    ws: null,
    heartbeatTimer: null,
    reconnectTimer: null,
    retries: 0,
    stopped: false,
    lastState: 'connected',
    leases: new Map([
      [lease0.leaseId, lease0],
      [castLease.leaseId, castLease],
    ]),
  };
  const roomLong = {
    roomKey: 'bilibili:21452505',
    canonicalRoomKey: 'bilibili:21452505',
    platform: 'bilibili',
    roomId: '21452505',
    realRoomId: '21452505',
    token: 2,
    ws: null,
    heartbeatTimer: null,
    reconnectTimer: null,
    retries: 0,
    stopped: false,
    lastState: 'connected',
    leases: new Map([[lease1.leaseId, lease1]]),
  };
  manager.rooms.set(roomShort.roomKey, roomShort);
  manager.rooms.set(roomLong.roomKey, roomLong);
  manager.leaseToRoomKey.set(lease0.leaseId, roomShort.roomKey);
  manager.leaseToRoomKey.set(castLease.leaseId, roomShort.roomKey);
  manager.leaseToRoomKey.set(lease1.leaseId, roomLong.roomKey);
  manager.leaseGenerationById.set(lease0.leaseId, 1);
  manager.leaseGenerationById.set(lease1.leaseId, 1);

  // 1. Same-batch add + delete must NOT project revoked SC to desktop or TV
  manager.applyDecodedSuperChats(
    roomShort,
    [{ id: 'bili:revoked-now', user: '撤回人', text: '不该投影', price: 30, ts: 1700000001000 }],
    ['bili:revoked-now'],
    { projectToDanmaku: true }
  );

  // 2. Deleting > 120 unknown IDs still enforces tombstone cap
  const manyUnknownDeletes = Array.from({ length: 150 }, (_, i) => `bili:unk-${i}`);
  manager.applyDecodedSuperChats(roomShort, [], manyUnknownDeletes, { projectToDanmaku: false });
  const storeAfterDeletes = manager.roomSuperChats.get('bilibili:21452505');
  assert.ok(storeAfterDeletes.deletedIds.size <= MAX_ROOM_SUPER_CHAT_TOMBSTONES);

  // 3. Real SC arrives on roomShort -> must broadcast to BOTH slot 0 AND slot 1 (alias roomLong)
  manager.setLocalAuthorUid('bilibili', '789');
  manager.applyDecodedSuperChats(
    roomShort,
    [{ id: 'bili:ok-1', user: '真粉', text: '正常SC', uid: 789, price: 50, ts: 1700000002000 }],
    [],
    { projectToDanmaku: true }
  );

  // 4. Flood 35 normal messages in the same batch window; SC projection survives on desktop & TV
  for (let i = 0; i < 35; i++) {
    manager.enqueueRoom(roomShort, `u${i}`, `刷屏弹幕 ${i}`);
  }

  await new Promise((r) => setTimeout(r, 180));

  const allDesktopMsgs = desktopBatches.flat();
  assert.equal(allDesktopMsgs.find((m) => m.superChat?.id === 'bili:ok-1')?.isSelf, true);
  assert.equal(
    allDesktopMsgs.some((m) => m.text === '不该投影'),
    false,
    'Same-batch deleted SC must not be projected to desktop'
  );
  const allCastMsgs = castBatches.flatMap((c) => c.batch);
  assert.equal(
    allCastMsgs.some((m) => m.text.includes('不该投影')),
    false,
    'Same-batch deleted SC must not be projected to TV'
  );
  const tvScMsg = allCastMsgs.find((m) => m.text.includes('[SC ¥50]'));
  assert.ok(tvScMsg, 'TV cast should receive surviving SC text under flood');
  assert.equal(tvScMsg.superChat, undefined);
  assert.equal(tvScMsg.isSelf, undefined);

  assert.ok(scEvents.some((e) => e.slotIndex === 0 && e.upserts?.some((u) => u.id === 'bili:ok-1')));
  assert.ok(scEvents.some((e) => e.slotIndex === 1 && e.upserts?.some((u) => u.id === 'bili:ok-1')));

  // 5. Hide desktop while TV keeps room alive -> SC arrives while hidden -> restore desktop triggers resyncRequired
  scEvents.length = 0;
  manager.setRendererHidden(true);
  manager.applyDecodedSuperChats(
    roomShort,
    [{ id: 'bili:while-hidden', user: '隐藏期SC', text: '恢复后同步', price: 100, ts: 1700000005000 }],
    [],
    { projectToDanmaku: true }
  );
  manager.setRendererHidden(false);
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(
    scEvents.some((e) => e.slotIndex === 0 && e.resyncRequired === true),
    'Restoring hidden renderer must emit resyncRequired for desktop slot'
  );

  // 6. stopSlot -> re-acquire advances desktop leaseGeneration monotonically (1 -> 2), while cast lease cleans up
  manager.releaseLease(castLease.leaseId);
  assert.equal(manager.leaseGenerationById.has(castLease.leaseId), false);
  manager.releaseLease(lease0.leaseId);
  assert.equal(manager.leaseGenerationById.get(lease0.leaseId), 1);
  // Simulate LivePane stopSlot -> startSlot on a different room (unsupported xhs avoids real WS while bumping gen)
  await manager.startSlot(0, 'xiaohongshu', 'note-1');
  assert.equal(manager.leaseGenerationById.get(lease0.leaseId), 2);

  manager.stopAll();
});

test('Renderer SC state reducer rejects cross-room stale generation and uses receive-order clear cursor', () => {
  let state = createEmptyRendererSuperChatState();
  const item1 = {
    id: 'bili:1',
    platform: 'bilibili',
    roomKey: 'bilibili:100',
    user: 'A',
    text: '第一条',
    price: 30,
    priceLabel: '¥30',
    receivedSeq: 1,
    ts: 5000,
    expiresAt: 65000,
  };
  const item2EarlierPlatformTs = {
    id: 'bili:2',
    platform: 'bilibili',
    roomKey: 'bilibili:100',
    user: 'B',
    text: '延迟到达但平台时间更早的SC',
    price: 100,
    priceLabel: '¥100',
    receivedSeq: 2,
    ts: 2000, // platform clock earlier than item1!
    expiresAt: 122000,
  };

  state = applySuperChatSnapshot(state, {
    slotIndex: 0,
    platform: 'bilibili',
    roomId: '100',
    roomKey: 'bilibili:100',
    leaseGeneration: 2,
    revision: 5,
    items: [item1],
  });

  // Cross-room stale event from generation 1 MUST be rejected
  const staleCrossRoom = applySuperChatEvent(state, {
    slotIndex: 0,
    platform: 'douyu',
    roomKey: 'douyu:999',
    leaseGeneration: 1,
    revision: 99,
    upserts: [{ ...item1, id: 'douyu:old', roomKey: 'douyu:999' }],
  });
  assert.equal(staleCrossRoom.state, state);

  // Cross-room stale snapshot from generation 1 MUST be rejected
  const staleSnap = applySuperChatSnapshot(state, {
    slotIndex: 0,
    platform: 'douyu',
    roomId: '999',
    roomKey: 'douyu:999',
    leaseGeneration: 1,
    revision: 99,
    items: [],
  });
  assert.equal(staleSnap, state);

  // Per-pane clear cursor uses receivedSeq (not platform ts), so late-arriving item2 is visible & newlyAdded!
  state = clearRendererSuperChatCursor(state);
  assert.equal(getVisibleRendererSuperChats(state).length, 0);

  const evRes = applySuperChatEvent(state, {
    slotIndex: 0,
    platform: 'bilibili',
    roomKey: 'bilibili:100',
    leaseGeneration: 2,
    revision: 6,
    upserts: [item2EarlierPlatformTs],
  });
  state = evRes.state;
  assert.equal(evRes.needsResync, false);
  assert.equal(evRes.newlyAdded.length, 1);
  assert.equal(getVisibleRendererSuperChats(state).length, 1);
  assert.equal(getVisibleRendererSuperChats(state)[0].id, 'bili:2');

  // Unicode 240-char truncation & price formatting
  const emoji250 = '😀'.repeat(250);
  assert.equal(Array.from(normalizeSuperChatText(emoji250)).length, 240);
  assert.equal(formatSuperChatPriceLabel(9.9), '¥9.9');
  assert.equal(formatSuperChatPriceLabel(30), '¥30');
  assert.equal(formatSuperChatPriceLabel(undefined), 'SC');
  assert.equal(resolveSuperChatPalette(1000).headerColor, '#b91c1c');
});

test('CastServer dev proxy allowlist includes SuperChatPanel and shared superchat module', () => {
  const castSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'cast-server.ts'), 'utf-8');
  assert.ok(castSource.includes("'/src/renderer/components/SuperChatPanel'"));
  assert.ok(castSource.includes("'/src/shared/superchat'"));
});
