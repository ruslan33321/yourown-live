const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const streamExtractor = require('../dist-electron/main/stream-extractor.js');
const { clearDiagnostics, getDiagnostics } = require('../dist-electron/main/diagnostics.js');

function chatFrame(body) {
  const content = Buffer.from(body + '\0');
  const header = Buffer.alloc(12);
  header.writeUInt32LE(content.length + 8, 0);
  header.writeUInt32LE(content.length + 8, 4);
  header.writeUInt16LE(689, 8);
  return { opcode: 2, payloadData: Buffer.concat([header, content]).toString('base64') };
}

class RoomWindow {
  constructor() {
    const debuggerClient = new EventEmitter();
    debuggerClient.attach = () => {};
    debuggerClient.sendCommand = async () => {};
    this.webContents = Object.assign(new EventEmitter(), {
      debugger: debuggerClient,
      setAudioMuted() {},
      setWindowOpenHandler() {},
      async executeJavaScript() {
        const emit = (method, params) => debuggerClient.emit('message', {}, method, params);
        emit('Network.webSocketCreated', { requestId: 'chat', url: 'wss://wsproxy.douyu.com:6673' });
        emit('Network.webSocketFrameSent', {
          requestId: 'chat',
          response: chatFrame('type@=chatmessage/sender@=456/content@=测试弹幕/'),
        });
        emit('Network.webSocketFrameReceived', {
          requestId: 'chat',
          response: chatFrame('type@=chatres/res@=987/'),
        });
        return 'submitted';
      },
    });
  }

  async loadURL(url) {
    if (url === 'about:blank') return;
    const redirects = [
      ['will-redirect', 'https://www.douyu.com/topic/lpl?rid=2288', false],
      ['will-navigate', 'https://www.douyu.com/beta/event/lpl.html', false],
      ['will-redirect', 'https://www.douyu.com.example.org/topic/lpl', true],
    ];
    for (const [event, target, shouldBlock] of redirects) {
      let blocked = false;
      this.webContents.emit(event, {
        url: target,
        isMainFrame: true,
        preventDefault: () => { blocked = true; },
      });
      // 发送器会捕获窗体错误，保留导航结果供测试直接断言。
      RoomWindow.navigationResults.push([target, blocked, shouldBlock]);
    }
  }

  isDestroyed() { return false; }
  destroy() {}
}

const electron = require.resolve('electron');
const originalElectron = require.cache[electron];
require.cache[electron] = { exports: { BrowserWindow: RoomWindow } };
const { DouyuDanmakuSender } = require('../dist-electron/main/douyu-danmaku-sender.js');
if (originalElectron) require.cache[electron] = originalElectron;
else delete require.cache[electron];

test('斗鱼允许站内多级活动房跳转，拒绝跨源导航，立即返回未知发送错误码', { timeout: 2000 }, async (t) => {
  RoomWindow.navigationResults = [];
  clearDiagnostics();
  t.mock.method(streamExtractor, 'resolveDouyuRealRid', async () => ({ rid: '2288' }));
  const sender = new DouyuDanmakuSender();
  const session = { cookies: { get: async () => [{ name: 'acf_auth', value: 'test-auth' }] } };

  const result = await sender.send(session, '2288', '测试弹幕');

  assert.equal(RoomWindow.navigationResults.length, 3);
  for (const [target, blocked, shouldBlock] of RoomWindow.navigationResults) {
    assert.equal(blocked, shouldBlock, target);
  }
  assert.deepEqual(result, { ok: false, error: '斗鱼拒绝了本次发送 (987)' });
  assert.match(getDiagnostics().at(-1).message, /未知发送回执码 \(987\)/);
});
