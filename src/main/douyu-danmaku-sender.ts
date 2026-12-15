import { setTimeout as delay } from 'node:timers/promises';
import { BrowserWindow, type Session } from 'electron';
import type { SendDanmakuResult } from '../shared/types';
import { recordDiagnostic } from './diagnostics';
import { resolveDouyuRealRid, withRequestDeadline } from './stream-extractor';

export interface DanmakuSendOptions {
  isStillValid?: () => boolean;
  signal?: AbortSignal;
}

export function isDanmakuSendValid(options?: DanmakuSendOptions): boolean {
  return !options?.signal?.aborted && options?.isStillValid?.() !== false;
}

export const DANMAKU_SEND_CANCELLED: SendDanmakuResult = {
  ok: false,
  error: '当前直播间已切换，已取消发送',
};

const DOUYU_ORIGIN = 'https://www.douyu.com';
const GATEWAY = 'wsproxy.douyu.com';
const DANMAKU_PROXY = 'danmuproxy.douyu.com';
const LOGIN_REQUIRED: SendDanmakuResult = {
  ok: false,
  needsLogin: true,
  error: '请登录斗鱼账号后再发弹幕',
};
const UNCONFIRMED: SendDanmakuResult = {
  ok: false,
  error: '未收到斗鱼发送回执，请先查看直播间弹幕再重试',
};
const CHAT_ERRORS: Readonly<Record<string, string>> = {
  '2': '当前账号在直播间被禁言',
  '5': '当前账号被斗鱼禁言',
  '6': '主播设置了仅粉丝可以发言',
  '206': '斗鱼拒绝了本次发送',
  '208': '斗鱼聊天连接未就绪',
  '289': '斗鱼限制重复发言',
  '290': '斗鱼限制了发言频率，请稍候',
  '356': '斗鱼拒绝了弹幕内容',
  '391': '斗鱼要求完成账号验证后才能发言',
};

function* readChatPackets(payload: string): Generator<Map<string, string>> {
  const buffer = Buffer.from(payload, 'base64');
  for (let offset = 0; offset + 12 <= buffer.length;) {
    const size = buffer.readUInt32LE(offset);
    const end = offset + 4 + size;
    if (size < 9 || size !== buffer.readUInt32LE(offset + 4) || end > buffer.length) return;
    const start = offset + 12;
    offset = end;
    if (buffer[end - 1] !== 0) continue;
    const body = buffer.toString('utf8', start, end - 1);
    if (!/(?:^|\/)type@=(chatmessage|chatres|chatmsg)\//.test(body)) continue;
    const fields = new Map<string, string>();
    for (const field of body.split('/')) {
      const separator = field.indexOf('@=');
      if (separator === -1) continue;
      const key = field.slice(0, separator);
      const value = field.slice(separator + 2).replace(/@S/g, '/').replace(/@A/g, '@');
      fields.set(key, value);
    }
    yield fields;
  }
}

type ComposerStatus = 'ready' | 'submitted' | 'login' | 'blocked' | 'missing' | 'waiting-blocked' | 'wrong-room' | 'too-long';

function checkRoomChat(origin: string, rid: string, text: string, submit: boolean): ComposerStatus {
  const page = window as Window & {
    room_id?: number | string;
    $ROOM?: { room_id?: number | string };
  };
  if (location.origin !== origin) return 'wrong-room';
  const pageRoomId = String(page.room_id || page.$ROOM?.room_id || '');
  if (/^[1-9]\d*$/.test(pageRoomId) && pageRoomId !== rid) return 'wrong-room';
  const composer = pageRoomId === rid ? document.querySelector('#js-player-asideMain .ChatSend') : null;
  const input = composer?.querySelector<HTMLElement>('.ChatSend-txt');
  const button = composer?.querySelector<HTMLButtonElement>('button.ChatSend-button');
  if (!input || !button) return 'missing';
  if (/登录/.test(input.dataset.placeholder || '')) return 'login';
  const editable = input.isContentEditable || (input instanceof HTMLTextAreaElement && !input.disabled && !input.readOnly);
  if (!editable || button.matches(':disabled, .is-gray, [aria-disabled="true"]')) return 'waiting-blocked';
  if (!button.getClientRects().length || !input.getClientRects().length) return 'missing';

  const limit = Number(input.getAttribute('maxlength'));
  if (limit > 0 && text.length > limit) return 'too-long';
  if (!submit) return 'ready';
  input.focus();
  if (input instanceof HTMLTextAreaElement) {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setValue?.call(input, text);
  } else {
    input.textContent = text;
  }
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  const draft = input instanceof HTMLTextAreaElement ? input.value : input.innerText;
  if (
    draft.trim() !== text ||
    !button.isConnected ||
    button.matches(':disabled, .is-gray, [aria-disabled="true"]')
  ) return 'blocked';
  button.click();
  return 'submitted';
}

export class DouyuDanmakuSender {
  private window: BrowserWindow | null = null;
  private inFlight = false;
  private disposed = false;

  public async send(session: Session, roomId: string, text: string, options?: DanmakuSendOptions): Promise<SendDanmakuResult> {
    const room = roomId.trim();
    if (!/^[\da-zA-Z_-]{1,64}$/.test(room)) return { ok: false, error: '无效的斗鱼房间号' };
    if (this.disposed) return { ok: false, error: '应用正在退出' };
    if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
    if (this.inFlight) return { ok: false, error: '上一条斗鱼弹幕仍在发送，请稍候' };
    this.inFlight = true;
    try {
      const cookies = await withRequestDeadline(4500, () => session.cookies.get({ url: DOUYU_ORIGIN }), options?.signal);
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      if (!cookies.some(({ name, value }) => (name === 'acf_auth' || name === 'dy_auth') && Boolean(value))) {
        return LOGIN_REQUIRED;
      }
      const { rid } = await withRequestDeadline(18_000, signal => resolveDouyuRealRid(room, { signal }), options?.signal);
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      if (!/^[1-9]\d{0,15}$/.test(rid)) return { ok: false, error: '无法确认斗鱼房间号' };
      if (this.disposed) return { ok: false, error: '应用正在退出' };
      return await this.sendFromRoom(session, room, rid, text, options);
    } catch {
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      return { ok: false, error: '斗鱼发弹幕服务暂不可用，请稍后重试' };
    } finally {
      this.closeWindow();
      this.inFlight = false;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.closeWindow();
  }

  private closeWindow(): void {
    const window = this.window;
    this.window = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  private async sendFromRoom(
    session: Session,
    room: string,
    rid: string,
    text: string,
    options?: DanmakuSendOptions
  ): Promise<SendDanmakuResult> {
    const roomUrl = `${DOUYU_ORIGIN}/${room}`;
    const window = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: {
        session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: 'document-user-activation-required',
      },
    });
    this.window = window;
    const contents = window.webContents;
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // 斗鱼活动房也会跳转到站内多级路径，发送前再核对页面里的真实房间号。
    const restrictRoomNavigation = (event: Electron.Event<{ url: string }>) => {
      const target = URL.parse(event.url);
      if (target?.origin !== DOUYU_ORIGIN || !/^\/[\w-]{1,64}(?:\/[\w.-]{1,64})*\/?$/.test(target.pathname)) {
        event.preventDefault();
      }
    };
    contents.on('will-navigate', restrictRoomNavigation);
    contents.on('will-redirect', (event) => {
      if (event.isMainFrame) restrictRoomNavigation(event);
    });

    const sockets = new Map<string, string>();
    let finish!: (result: SendDanmakuResult) => void;
    const reply = new Promise<SendDanmakuResult>((resolve) => { finish = resolve; });
    let clicking = false;
    let sendSocket = '';
    let sender = '';
    const wireText = text.replace(/\\/g, '\\\\');
    const timeout = new AbortController();
    const canSubmit = () => !timeout.signal.aborted && !this.disposed && isDanmakuSendValid(options);
    let cancel!: () => void;
    const cancelled = new Promise<SendDanmakuResult>(resolve => {
      cancel = () => {
        // 终止此窗口的页面执行，包括已经派发、仍在等待执行的提交脚本。
        this.closeWindow();
        resolve(DANMAKU_SEND_CANCELLED);
      };
    });
    options?.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const run = async (): Promise<SendDanmakuResult> => {
        if (!canSubmit()) return DANMAKU_SEND_CANCELLED;
        await window.loadURL('about:blank');
        if (!canSubmit()) return DANMAKU_SEND_CANCELLED;
        contents.debugger.attach('1.3');
        contents.debugger.on('message', (_event, method, params) => {
          if (!params) return;
          const { requestId, url, response } = params;
          if (method === 'Network.webSocketCreated' && typeof url === 'string' && URL.canParse(url)) {
            const target = new URL(url);
            if (target.protocol === 'wss:' && (target.hostname === GATEWAY || target.hostname === DANMAKU_PROXY)) {
              sockets.set(requestId, target.hostname);
            }
            return;
          }
          if (method === 'Network.webSocketClosed') sockets.delete(requestId);
          if (
            !clicking || !sockets.has(requestId) || response?.opcode !== 2 ||
            typeof response.payloadData !== 'string'
          ) return;
          if (method === 'Network.webSocketFrameSent' && sockets.get(requestId) === GATEWAY) {
            for (const fields of readChatPackets(response.payloadData)) {
              const content = fields.get('content');
              const uid = fields.get('sender');
              if (fields.get('type') === 'chatmessage' && uid && (content === text || content === wireText)) {
                sendSocket = requestId;
                sender = uid;
              }
            }
          }
          if (method !== 'Network.webSocketFrameReceived' || !sender) return;
          for (const fields of readChatPackets(response.payloadData)) {
            if (
              fields.get('type') === 'chatmsg' && fields.get('uid') === sender &&
              fields.get('rid') === rid && fields.get('txt') === text
            ) {
              finish({ ok: true });
            }
            if (fields.get('type') === 'chatres' && requestId === sendSocket) {
              const code = fields.get('res') ?? '';
              if (code === '0') {
                finish({ ok: true });
              } else if (Object.hasOwn(CHAT_ERRORS, code)) {
                finish({ ok: false, error: CHAT_ERRORS[code] });
              } else if (code) {
                recordDiagnostic('warn', 'danmaku', `[douyu#${rid}] 未知发送回执码 (${code})`);
                finish({ ok: false, error: `斗鱼拒绝了本次发送 (${code})` });
              }
            }
          }
        });
        await contents.debugger.sendCommand('Network.enable');
        if (!canSubmit()) return DANMAKU_SEND_CANCELLED;
        await window.loadURL(roomUrl);
        const script = `(${checkRoomChat.toString()})(${JSON.stringify(DOUYU_ORIGIN)}, ${JSON.stringify(rid)}, ${JSON.stringify(text)}`;
        let status: ComposerStatus = 'missing';
        for (let attempt = 0; attempt < 36; attempt += 1) {
          if (!canSubmit()) return DANMAKU_SEND_CANCELLED;
          status = await contents.executeJavaScript(`${script}, false)`) as ComposerStatus;
          if (status === 'ready' || status === 'submitted') {
            if (!canSubmit()) return DANMAKU_SEND_CANCELLED;
            clicking = true;
            status = await contents.executeJavaScript(`${script}, true)`) as ComposerStatus;
          }
          if (status !== 'missing' && status !== 'waiting-blocked') break;
          clicking = false;
          if (attempt < 35) await delay(200, undefined, { signal: timeout.signal });
        }
        switch (status) {
          case 'submitted':
            return Promise.race([reply, delay(7000, UNCONFIRMED, { signal: timeout.signal })]);
          case 'login':
            return LOGIN_REQUIRED;
          case 'blocked':
          case 'waiting-blocked':
            return { ok: false, error: '斗鱼当前未开放发言，可能正在冷却或受到房间限制' };
          case 'too-long':
            return { ok: false, error: '弹幕长度超过当前斗鱼房间限制' };
          case 'wrong-room':
            return { ok: false, error: '斗鱼返回的房间与当前直播间不一致，弹幕未发送' };
          case 'missing':
          case 'ready':
            return { ok: false, error: '斗鱼弹幕控件暂未就绪，请稍后重试' };
        }
      };
      return await Promise.race([
        run(),
        cancelled,
        delay(22000, undefined, { signal: timeout.signal }).then(() => {
          return clicking ? UNCONFIRMED : { ok: false, error: '加载斗鱼直播间超时，请稍后重试' };
        }),
      ]);
    } catch (error) {
      if (!canSubmit()) return DANMAKU_SEND_CANCELLED;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      recordDiagnostic('warn', 'danmaku', `[douyu#${rid}] ${clicking ? '提交失败' : '载入发送页面失败'} (${code || '未知错误'})`);
      return clicking ? UNCONFIRMED : { ok: false, error: '斗鱼弹幕连接失败，请稍后重试' };
    } finally {
      options?.signal?.removeEventListener('abort', cancel);
      timeout.abort();
    }
  }
}
