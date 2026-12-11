import fs from 'node:fs';
const WS_URL = process.argv[2];
const ws = new WebSocket(WS_URL);
let id = 0; const pending = new Map();
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, {res, rej}); ws.send(JSON.stringify({id:i,method:m,params:p})); });
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const {res, rej} = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
ws.onopen = async () => {
  await send('Runtime.enable');
  await send('Input.dispatchMouseEvent', {type:'mouseMoved', x: 1200, y: 500, buttons: 0});
  await sleep(1500);
  const shot = await send('Page.captureScreenshot', {format:'png'});
  fs.writeFileSync('/tmp/merged2.png', Buffer.from(shot.data, 'base64'));
  console.log('saved');
  ws.close(); process.exit(0);
};
ws.onerror = () => process.exit(1);
