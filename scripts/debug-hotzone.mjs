const WS_URL = process.argv[2];
const ws = new WebSocket(WS_URL);
let id = 0; const pending = new Map();
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, {res, rej}); ws.send(JSON.stringify({id:i,method:m,params:p})); });
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const {res, rej} = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ev = async (x) => { const r = await send('Runtime.evaluate', {expression: x, returnByValue: true, awaitPromise: true}); if (r.exceptionDetails) return 'ERR: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };

ws.onopen = async () => {
  await send('Runtime.enable');
  await sleep(1500);

  console.log('BEFORE  persisted:', await ev("window.livehub.loadState().then(s => JSON.stringify(s.settings.sidebarShortcut ?? null))"));

  const reg = await ev("window.livehub.setSidebarShortcut('Control+Shift+B').then(r => JSON.stringify(r))");
  console.log('register:', reg);
  await sleep(1200);

  console.log('AFTER   persisted:', await ev("window.livehub.loadState().then(s => JSON.stringify(s.settings.sidebarShortcut ?? null))"));

  ws.close(); process.exit(0);
};
ws.onerror = () => process.exit(1);
