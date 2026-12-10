const https = require('node:https');
const { createRequire } = require('node:module');
const fs = require('node:fs');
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

  // Evaluate the signing script in Node's vm (global scope works there).
  const vm = require('node:vm');
  const ctx = vm.createContext({ __rid: rid, __did: '10000000000000000000000000001501', __tt: 0, CryptoJS: { MD5: (s) => ({ toString: () => s }) } });
  // The script needs a real MD5; provide a stub is wrong, so extract from signer.
  const signerSrc = fs.readFileSync(path.resolve('src/main/douyu-signer.ts'), 'utf8');
  const startI = signerSrc.indexOf('const MD5_LIB = ');
  const endI = signerSrc.indexOf('`;', startI);
  const md5Body = signerSrc.slice(startI + 'const MD5_LIB = `'.length, endI);
  vm.runInContext(md5Body, ctx);

  ctx.__tt = Math.floor(Date.now() / 1000);
  vm.runInContext(code, ctx);
  const raw = vm.runInContext('String(ub98484234(__rid, __did, __tt))', ctx);
  console.log('SIG:', raw.slice(0, 80));

  const body = raw + '&cdn=&rate=0&ver=Douyu_223061205&iar=0&ive=0&hevc=0&fa=0';
  const playRaw = await post('https://www.douyu.com/lapi/live/getH5Play/' + rid, {
    'User-Agent': UA, Referer: 'https://www.douyu.com/' + rid, 'Content-Type': 'application/x-www-form-urlencoded',
  }, body);
  const play = JSON.parse(playRaw);
  if (play.error !== 0) { console.error('play error', playRaw.slice(0, 200)); process.exit(1); }
  console.log('URL:' + play.data.rtmp_url + '/' + play.data.rtmp_live);
})();
