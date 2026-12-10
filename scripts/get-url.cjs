const https = require('node:https');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const rid = process.argv[2] || '11328146';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

function get(url, headers) {
  return new Promise((res, rej) => {
    https.get(url, { headers }, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    }).on('error', rej);
  });
}
function post(url, headers, body) {
  return new Promise((res, rej) => {
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, path: u.pathname, method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    });
    req.on('error', rej);
    req.write(body);
    req.end();
  });
}

(async () => {
  const encRaw = await get('https://www.douyu.com/swf_api/homeH5Enc?rids=' + rid, { 'User-Agent': UA, Referer: 'https://www.douyu.com/' });
  const code = JSON.parse(encRaw).data['room' + rid];

  // Extract MD5_LIB from the TS source and run both it and the room script in one context.
  const signerSrc = fs.readFileSync(path.resolve('src/main/douyu-signer.ts'), 'utf8');
  const s = signerSrc.indexOf('const MD5_LIB = `');
  const e2 = signerSrc.indexOf('`;', s);
  const md5Body = signerSrc.slice(s + 'const MD5_LIB = `'.length, e2);

  const ctx = vm.createContext({});
  ctx.window = ctx; // MD5_LIB assigns to window.CryptoJS
  vm.runInContext(md5Body, ctx);
  ctx.__rid = rid;
  ctx.__did = '10000000000000000000000000001501';
  ctx.__tt = Math.floor(Date.now() / 1000);
  vm.runInContext(code, ctx);
  const sig = vm.runInContext('String(ub98484234(__rid, __did, __tt))', ctx);

  const body = sig + '&cdn=&rate=0&ver=Douyu_223061205&iar=0&ive=0&hevc=0&fa=0';
  const playRaw = await post('https://www.douyu.com/lapi/live/getH5Play/' + rid, {
    'User-Agent': UA, Referer: 'https://www.douyu.com/' + rid, 'Content-Type': 'application/x-www-form-urlencoded',
  }, body);
  const play = JSON.parse(playRaw);
  if (play.error !== 0) { console.error('ERR', playRaw.slice(0, 150)); process.exit(1); }
  const url = play.data.rtmp_url + '/' + play.data.rtmp_live;
  fs.writeFileSync('/tmp/douyu-stream-url.txt', url);
  console.log('URL saved, len=', url.length);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
