// Local end-to-end recording diagnostic.
// Usage: npx electron scripts/diag-recording.mjs [rid] [seconds]
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rid = process.argv[2] || '11328146';
const seconds = Number(process.argv[3] || 10);
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const log = (...a) => console.log('[rec]', ...a);

async function fetchSignCode() {
  log('fetching sign code...');
  const res = await fetch(`https://www.douyu.com/swf_api/homeH5Enc?rids=${rid}`, {
    headers: { 'User-Agent': UA, Referer: `https://www.douyu.com/${rid}` },
  });
  log('sign code http:', res.status);
  const j = await res.json();
  const code = j?.data?.[`room${rid}`] || '';
  log('sign code length:', code.length);
  return code;
}

async function resolveStream(rid) {
  const code = await fetchSignCode();
  if (!code) throw new Error('no sign code');

  log('creating signer window...');
  const win = new BrowserWindow({
    width: 320, height: 240, show: false, skipTaskbar: true,
    webPreferences: { partition: 'diag-rec', sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.webContents.on('render-process-gone', (_e, d) => log('renderer gone:', JSON.stringify(d)));
  win.webContents.setUserAgent(UA);
  log('loading about:blank...');
  await win.loadURL('about:blank');
  log('blank loaded');

  const md5 = fs.readFileSync(new URL('./diag-md5.js', import.meta.url), 'utf8');
  log('injecting md5, len=', md5.length);
  await win.webContents.executeJavaScript(md5 + '\nvoid 0', true);
  log('md5 injected');

  const did = '10000000000000000000000000001501';
  const tt = Math.floor(Date.now() / 1000);
  await win.webContents.executeJavaScript(
    `window.__rid=${JSON.stringify(rid)};window.__did=${JSON.stringify(did)};window.__tt=${tt};\n${code}\nvoid 0`,
    true
  );
  log('calling signature fn...');
  const raw = await win.webContents.executeJavaScript(
    `(function(){ return typeof ub98484234 === 'function' ? String(ub98484234(${JSON.stringify(rid)}, ${JSON.stringify(did)}, ${tt})) : ''; })()`,
    true
  );
  log('signature raw:', JSON.stringify(String(raw).slice(0, 100)));
  win.hide();
  if (!raw) throw new Error('empty signature');

  const body = `${raw}&cdn=&rate=0&ver=Douyu_223061205&iar=0&ive=0&hevc=0&fa=0`;
  log('posting getH5Play...');

  const j = await new Promise((resolve, reject) => {
    const req = https.request(
      `https://www.douyu.com/lapi/live/getH5Play/${rid}`,
      {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: `https://www.douyu.com/${rid}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          log('getH5Play http:', res.statusCode, 'len=', data.length);
          try {
            resolve(JSON.parse(data));
          } catch (err) {
            reject(new Error('bad json: ' + data.slice(0, 200)));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('getH5Play timeout')));
    req.write(body);
    req.end();
  });
  if (j?.error !== 0 || !j?.data?.rtmp_url) throw new Error('getH5Play failed: ' + JSON.stringify(j).slice(0, 200));
  return {
    flvUrl: `${j.data.rtmp_url}/${j.data.rtmp_live}`,
    referer: `https://www.douyu.com/${rid}`,
  };
}

let keepAlive = null;

// Keep the app running even when no window exists; the diagnostic destroys its
// signer window before the HTTP and recording work completes.
app.on('window-all-closed', (e) => {
  // no-op: survive until we call app.exit()
});

app.whenReady().then(async () => {
  // Electron quits when no window/handle keeps it alive. Our signer window is
  // destroyed before the HTTP work finishes, so hold a timer for the duration.
  keepAlive = setInterval(() => {}, 1 << 30);

  const outDir = path.join(os.tmpdir(), 'yol-rec-test-' + Date.now());
  fs.mkdirSync(outDir, { recursive: true });

  try {
    log('resolving stream...');
    const { flvUrl, referer } = await resolveStream(rid);
    log('stream url:', flvUrl.slice(0, 120) + '...');

    // Locate the native addon the same way the app does.
    const candidates = [
      'src/native/livehub-core.darwin-arm64.node',
      'dist-electron/native/livehub-core.darwin-arm64.node',
    ];
    let native = null;
    for (const c of candidates) {
      const abs = path.resolve(c);
      if (fs.existsSync(abs)) {
        try {
          native = require(abs);
          log('native loaded from', c);
          break;
        } catch (e) {
          log('load failed', c, e.message);
        }
      }
    }
    if (!native) throw new Error('native addon not found');
    log('recording exports:', Object.keys(native).filter((k) => /ecord/i.test(k)).join(','));

    const id = 'diag-' + Date.now();
    log('calling startRecording...');
    await native.startRecording({
      id,
      url: flvUrl,
      referer,
      userAgent: UA,
      outputDir: outDir,
      fileName: 'diag.mp4',
    });
    log('startRecording returned OK');

    const t0 = Date.now();
    const poll = setInterval(() => {
      const st = native.getRecordingStatus(id);
      log(`t+${((Date.now() - t0) / 1000).toFixed(0)}s status=`, JSON.stringify(st));
    }, 3000);

    await new Promise((r) => setTimeout(r, seconds * 1000));
    clearInterval(poll);

    log('stopping...');
    native.stopRecording(id);
    const result = await native.awaitRecordingFinalized(id, 15000);
    log('finalize result:', JSON.stringify(result));

    const files = fs.readdirSync(outDir).map((f) => {
      const st = fs.statSync(path.join(outDir, f));
      return `${f} (${st.size} bytes)`;
    });
    log('files:', files.join(', '));

    for (const f of fs.readdirSync(outDir)) {
      const buf = fs.readFileSync(path.join(outDir, f));
      if (buf.length > 8) {
        log(f, 'ftyp=', buf.subarray(4, 8).toString(), 'has moov=', buf.includes('moov'), 'has moof=', buf.includes('moof'));
      }
    }
    log('output dir:', outDir);
  } catch (e) {
    log('FAILED:', e && e.stack ? e.stack : String(e));
  }
  if (keepAlive) clearInterval(keepAlive);
  app.exit(0);
});
