// Minimal native-only recording test: no Electron windows, no network signing.
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const requireFromHere = createRequire(__filename);

(async () => {
  const outDir = path.join(os.tmpdir(), 'yol-native-test-' + Date.now());
  fs.mkdirSync(outDir, { recursive: true });

  const url = process.argv[2];
  const ua = process.argv[3] || '';
  if (!url) {
    console.error('usage: node test-native-record.cjs <flvUrl> [userAgent]');
    process.exit(1);
  }

  const candidates = [
    'src/native/livehub-core.darwin-arm64.node',
    'dist-electron/native/livehub-core.darwin-arm64.node',
  ];
  let native = null;
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (fs.existsSync(abs)) {
      try { native = requireFromHere(abs); console.log('native:', c); break; } catch (e) { console.log('load fail', c, e.message); }
    }
  }
  if (!native) { console.error('no native addon'); process.exit(1); }

  const id = 'native-' + Date.now();
  console.log('UA =', JSON.stringify(ua));
  try {
    await native.startRecording({
      id,
      url,
      fallbackUrl: null,
      referer: 'https://www.douyu.com/11328146',
      userAgent: ua,
      cookie: '',
      outputDir: outDir,
      fileName: 'native.mp4',
    });
    console.log('startRecording OK');
  } catch (e) {
    console.error('startRecording THREW:', e && e.message ? e.message : String(e));
    process.exit(2);
  }

  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    console.log('t+' + (i + 1) * 2 + 's', JSON.stringify(native.getRecordingStatus(id)));
  }

  native.stopRecording(id);
  try {
    const res = await native.awaitRecordingFinalized(id, 15000);
    console.log('finalized:', JSON.stringify(res));
  } catch (e) {
    console.error('await THREW:', e && e.message ? e.message : String(e));
  }
  console.log('files:', fs.readdirSync(outDir).map((f) => f + ':' + fs.statSync(path.join(outDir, f)).size).join(', '));
})();
