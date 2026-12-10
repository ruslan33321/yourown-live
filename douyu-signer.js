"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.disposeDouyuSigner = disposeDouyuSigner;
exports.signDouyuQuery = signDouyuQuery;
const electron_1 = require("electron");
const diagnostics_1 = require("./diagnostics");
/**
 * 斗鱼 ub98484234 签名器。
 *
 * 历史实现把平台下发的 JS 丢进主进程 node:vm 执行，并向沙箱注入宿主函数 CryptoJS.MD5。
 * 由于 node:vm 不是安全边界，宿主函数的 `constructor` 可以取回主进程的 Function 构造器，
 * 再拿到 process —— 一旦那段 HTTPS 响应被篡改，就是主进程任意代码执行。
 *
 * 现在改成：隐藏的 sandbox 渲染进程 + about:blank，远程脚本只运行在 Chromium 沙箱里，
 * 进程内没有 Node、没有 IPC 桥，签名结果以字符串回传。语气与抖音签名窗口保持一致。
 */
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';
const LOAD_TIMEOUT_MS = 5000;
const INSTALL_TIMEOUT_MS = 4000;
const CALL_TIMEOUT_MS = 2500;
// 纯 JS MD5，替代原先注入沙箱的宿主函数。斗鱼脚本只用到 CryptoJS.MD5(...).toString()。
const MD5_LIB = `
function __livehubMd5(input) {
  var s = String(input);
  var bytes = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      var c2 = s.charCodeAt(++i);
      var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    } else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  function add32(a, b) { return (a + b) & 0xffffffff; }
  function cmn(q, a, b, x, sh, t) {
    a = add32(add32(a, q), add32(x, t));
    return add32((a << sh) | (a >>> (32 - sh)), b);
  }
  function ff(a, b, c, d, x, sh, t) { return cmn((b & c) | (~b & d), a, b, x, sh, t); }
  function gg(a, b, c, d, x, sh, t) { return cmn((b & d) | (c & ~d), a, b, x, sh, t); }
  function hh(a, b, c, d, x, sh, t) { return cmn(b ^ c ^ d, a, b, x, sh, t); }
  function ii(a, b, c, d, x, sh, t) { return cmn(c ^ (b | ~d), a, b, x, sh, t); }
  function cycle(x, k) {
    var a = x[0], b = x[1], c = x[2], d = x[3];
    a = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586);
    c = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330);
    a = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426);
    c = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983);
    a = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417);
    c = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162);
    a = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101);
    c = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329);
    a = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632);
    c = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302);
    a = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083);
    c = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848);
    a = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690);
    c = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501);
    a = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784);
    c = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734);
    a = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463);
    c = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556);
    a = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353);
    c = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640);
    a = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222);
    c = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189);
    a = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835);
    c = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651);
    a = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415);
    c = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055);
    a = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606);
    c = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799);
    a = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744);
    c = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649);
    a = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379);
    c = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551);
    x[0] = add32(a, x[0]); x[1] = add32(b, x[1]); x[2] = add32(c, x[2]); x[3] = add32(d, x[3]);
  }
  var n = bytes.length, i2, state = [1732584193, -271733879, -1732584194, 271733878], k = [];
  for (i2 = 0; i2 < n - 3; i2 += 4) k.push(bytes[i2] | (bytes[i2 + 1] << 8) | (bytes[i2 + 2] << 16) | (bytes[i2 + 3] << 24));
  var tail = [];
  for (; i2 < n; i2++) tail.push(bytes[i2]);
  var need = 64 - ((n + 9) % 64);
  if (need === 64) need = 0;
  var padded = tail.concat([0x80]);
  for (var p = 0; p < need; p++) padded.push(0);
  var bitLen = n * 8;
  padded.push(bitLen & 0xff, (bitLen >>> 8) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 24) & 0xff, 0, 0, 0, 0);
  for (var j = 0; j < padded.length; j += 4) {
    k.push(padded[j] | (padded[j + 1] << 8) | (padded[j + 2] << 16) | (padded[j + 3] << 24));
  }
  for (var q = 0; q < k.length; q += 16) cycle(state, k.slice(q, q + 16));
  function hex(v) {
    var out = '';
    for (var b = 0; b < 4; b++) {
      var byte = (v >>> (b * 8)) & 0xff;
      out += ('0' + byte.toString(16)).slice(-2);
    }
    return out;
  }
  return hex(state[0]) + hex(state[1]) + hex(state[2]) + hex(state[3]);
}
window.__livehubMd5 = __livehubMd5;
window.CryptoJS = window.CryptoJS || {};
window.CryptoJS.MD5 = function (value) {
  var hex = __livehubMd5(value);
  return {
    toString: function () { return hex; },
    valueOf: function () { return hex; },
  };
};
`;
let signerWin = null;
let readyPromise = null;
let loadedRid = '';
let lock = Promise.resolve();
function withLock(task) {
    const run = lock.then(task, task);
    lock = run.then(() => undefined, () => undefined);
    return run;
}
function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms);
        promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}
function disposeDouyuSigner() {
    loadedRid = '';
    const win = signerWin;
    signerWin = null;
    if (!win)
        return;
    try {
        if (!win.isDestroyed())
            win.destroy();
    }
    catch {
        // Ignore teardown errors
    }
}
async function ensureSignerWindow() {
    if (signerWin && !signerWin.isDestroyed())
        return signerWin;
    if (readyPromise) {
        const pending = await readyPromise;
        if (pending && !pending.isDestroyed())
            return pending;
        throw new Error('斗鱼签名窗口不可用');
    }
    const pending = (async () => {
        const win = new electron_1.BrowserWindow({
            width: 320,
            height: 240,
            show: false,
            skipTaskbar: true,
            webPreferences: {
                partition: 'douyu-signer',
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                webviewTag: false,
                images: false,
                spellcheck: false,
                backgroundThrottling: false,
                // about:blank 是 opaque origin，Chromium 对非 file/https 起源默认关闭 webSecurity。
                // 远程签名脚本本身就在这个进程里跑，显式打开同源策略，避免它向任意站点发起跨域请求。
                webSecurity: true,
                allowRunningInsecureContent: false,
                experimentalFeatures: false,
            },
        });
        win.webContents.setUserAgent(DESKTOP_UA);
        // 独立分区不继承 live/default 的处理器，这里显式全部拒绝：签名脚本不需要任何浏览器权限。
        win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        win.webContents.session.setPermissionCheckHandler(() => false);
        win.webContents.on('render-process-gone', () => {
            (0, diagnostics_1.recordDiagnostic)('warn', 'stream', '[douyu-signer] 签名渲染进程退出，已回收');
            disposeDouyuSigner();
        });
        win.on('closed', () => {
            if (signerWin === win)
                signerWin = null;
        });
        try {
            await withTimeout(win.loadURL('about:blank'), LOAD_TIMEOUT_MS, '签名窗口加载');
        }
        catch (err) {
            try {
                if (!win.isDestroyed())
                    win.destroy();
            }
            catch {
                // Ignore
            }
            throw err;
        }
        signerWin = win;
        return win;
    })().finally(() => {
        readyPromise = null;
    });
    readyPromise = pending;
    const win = await pending;
    if (win.isDestroyed())
        throw new Error('斗鱼签名窗口创建失败');
    return win;
}
function sanitizeSign(raw, rid) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text)
        return '';
    // 签名结果是 urlencoded 查询串（v=...&stt=...），只接受可打印且无空白的字符集
    if (text.length > 600 || !/^[A-Za-z0-9%&=_.~:+-]+$/.test(text) || !text.includes('=')) {
        (0, diagnostics_1.recordDiagnostic)('warn', 'stream', `[douyu#${rid}] 签名结果格式异常，已丢弃`);
        return '';
    }
    return text;
}
/**
 * 在 sandbox 渲染进程里装载房间级签名脚本并调用 ub98484234。
 * 同一时间只允许一个脚本处于装载状态，切换房间时重新注入（脚本内部按房间闭包）。
 */
async function signDouyuQuery(rid, did, tt, jsCode) {
    if (!jsCode)
        return '';
    return withLock(async () => {
        let win;
        try {
            win = await ensureSignerWindow();
        }
        catch (err) {
            (0, diagnostics_1.recordDiagnostic)('warn', 'stream', `[douyu#${rid}] 签名窗口不可用：${err instanceof Error ? err.message : String(err)}`);
            return '';
        }
        try {
            if (loadedRid !== rid) {
                loadedRid = '';
                // MD5_LIB 尾部是 `window.CryptoJS.MD5 = function...`，赋值表达式返回函数对象，
                // 不可结构化克隆。它只定义全局、不依赖顶层声明外泄，因此用 "顶层 + void 0"。
                await withTimeout(win.webContents.executeJavaScript(`${MD5_LIB}\nvoid 0`, true), INSTALL_TIMEOUT_MS, '签名脚本注入');
                // 与旧实现一致：脚本装载前先写入 __rid/__did/__tt，兼容按全局变量取值的变体。
                //
                // 两个约束必须同时满足：
                //  1) 脚本要在**页面顶层**执行，`function ub98484234` 才会成为全局函数。
                //     实测：包进 IIFE 或走 new Function 后声明留在局部作用域，typeof 恒为
                //     undefined（new Function 的函数体有自己的作用域，声明不外泄）。
                //  2) 末尾表达式必须是可结构化克隆的值，否则 executeJavaScript 回传时会抛
                //     "An object could not be cloned."（斗鱼脚本尾部是超长数组字面量）。
                // 因此用 "顶层拼接 + 末尾 void 0"，而不是包裹。
                const bootstrap = `window.__rid=${JSON.stringify(rid)};window.__did=${JSON.stringify(did)};window.__tt=${JSON.stringify(tt)};`;
                const installScript = `${bootstrap}\n${jsCode}\nvoid 0`;
                await withTimeout(win.webContents.executeJavaScript(installScript, true), INSTALL_TIMEOUT_MS, '签名脚本装载');
                loadedRid = rid;
            }
            const call = `(function(){window.__rid=${JSON.stringify(rid)};window.__did=${JSON.stringify(did)};window.__tt=${JSON.stringify(tt)};return (typeof ub98484234 === 'function') ? String(ub98484234(${JSON.stringify(rid)}, ${JSON.stringify(did)}, ${JSON.stringify(tt)})) : '';})()`;
            const raw = await withTimeout(win.webContents.executeJavaScript(call, true), CALL_TIMEOUT_MS, '签名调用');
            return sanitizeSign(raw, rid);
        }
        catch (err) {
            loadedRid = '';
            (0, diagnostics_1.recordDiagnostic)('warn', 'stream', `[douyu#${rid}] 签名执行异常：${err instanceof Error ? err.message : String(err)}`);
            // 脚本死循环 / 崩溃时窗口不可信，直接回收，下次重新建
            disposeDouyuSigner();
            return '';
        }
    });
}
