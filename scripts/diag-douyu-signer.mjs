// Local reproduction of the Douyu signing path.
// Run with: npx electron scripts/diag-douyu-signer.mjs <rid>
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';

const rid = process.argv[2] || '11328146';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

function log(...a) {
  console.log('[diag]', ...a);
}

async function fetchCode() {
  const res = await fetch(`https://www.douyu.com/swf_api/homeH5Enc?rids=${rid}`, {
    headers: { 'User-Agent': UA, Referer: `https://www.douyu.com/${rid}` },
  });
  const json = await res.json();
  return json?.data?.[`room${rid}`] || '';
}

app.whenReady().then(async () => {
  const code = await fetchCode();
  log('script length:', code.length);
  if (!code) {
    log('FAILED to fetch script');
    app.exit(1);
    return;
  }

  const win = new BrowserWindow({
    width: 320,
    height: 240,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      partition: 'douyu-signer-diag',
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      images: false,
      backgroundThrottling: false,
      webSecurity: true,
    },
  });
  win.webContents.setUserAgent(UA);
  await win.loadURL('about:blank');
  log('window loaded');

  const md5Lib = fs.readFileSync(new URL('./diag-md5.js', import.meta.url), 'utf8');

  try {
    await win.webContents.executeJavaScript(`void (function(){\n${md5Lib}\n})();`, true);
    log('md5 injected');
  } catch (e) {
    log('MD5 inject FAILED:', e.message);
  }

  const did = '10000000000000000000000000001501';
  const tt = Math.floor(Date.now() / 1000);
  const bootstrap = `window.__rid=${JSON.stringify(rid)};window.__did=${JSON.stringify(did)};window.__tt=${JSON.stringify(tt)};`;
  // First: is the script even syntactically valid in this engine?
  const syntaxCheck = await win.webContents.executeJavaScript(
    `(function(){ try { new Function(${JSON.stringify(code)}); return 'SYNTAX_OK'; } catch(e) { return 'SYNTAX_ERR: ' + e.message; } })()`,
    true
  );
  log('syntax check:', syntaxCheck);

  // Evaluate expressions directly at page top level (NOT nested inside a function).
  // executeJavaScript runs its source as a script in the page; wrapping in a
  // function keeps declarations local, which is what broke the probe earlier.
  const t = (src) => win.webContents.executeJavaScript(src, true);

  log('A direct fn decl:', await t('function __a(){return 1} typeof __a;'));
  log('B window assign:', await t('window.__b = function(){return 2}; typeof __b;'));
  log('C var assign:', await t('var __c = function(){return 3}; typeof __c;'));
  log('D new Function:', await t('new Function("function __d(){return 4}")(); typeof __d;'));
  log('E indirect eval:', await t('(0, eval)("function __e(){return 5}"); typeof __e;'));

  // Then: run it and capture any thrown error.
  const runResult = await win.webContents.executeJavaScript(
    `(function(){ try { var __f = new Function(${JSON.stringify(code)}); __f(); return 'RUN_OK | typeof ub=' + typeof ub98484234 + ' | win.ub=' + typeof window.ub98484234; } catch(e) { return 'RUN_ERR: ' + (e && e.message ? e.message : String(e)); } })()`,
    true
  );
  log('run result:', runResult);

  // Correct approach: run the script at page top level so its function
  // declarations become globals, then end with an expression that evaluates to
  // undefined so the IPC result is structured-cloneable.
  const install = bootstrap + '\n' + code + '\nvoid 0';

  try {
    await win.webContents.executeJavaScript(install, true);
    log('sign script installed (top-level)');
  } catch (e) {
    log('install FAILED:', e.message);
  }

  const probe = await win.webContents.executeJavaScript(
    '(function(){return JSON.stringify({' +
      'fn: typeof ub98484234,' +
      'winFn: typeof window.ub98484234,' +
      'rid: typeof window.__rid,' +
      'did: typeof window.__did,' +
      'tt: typeof window.__tt,' +
      'md5: typeof (window.CryptoJS && window.CryptoJS.MD5)' +
      '})})()',
    true
  );
  log('probe:', probe);

  const call = `(function(){
    try {
      if (typeof ub98484234 !== 'function') return '__NO_FUNC__';
      var r = ub98484234(${JSON.stringify(rid)}, ${JSON.stringify(did)}, ${tt});
      return String(r);
    } catch (e) { return '__THREW__:' + (e && e.message ? e.message : String(e)); }
  })()`;
  const raw = await win.webContents.executeJavaScript(call, true);
  log('signature raw:', JSON.stringify(String(raw).slice(0, 300)));

  // Now try the real getH5Play with the signature.
  if (raw && !String(raw).startsWith('__')) {
    const body = `${raw}&cdn=&rate=0&ver=Douyu_223061205&iar=0&ive=0&hevc=0&fa=0`;
    try {
      const res = await fetch(`https://www.douyu.com/lapi/live/getH5Play/${rid}`, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: `https://www.douyu.com/${rid}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });
      const text = await res.text();
      log('getH5Play status:', res.status, 'body:', text.slice(0, 500));
    } catch (e) {
      log('getH5Play FAILED:', e.message);
    }
  }

  win.destroy();
  app.exit(0);
});
