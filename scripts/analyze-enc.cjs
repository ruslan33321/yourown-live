const fs = require('fs');
const j = JSON.parse(fs.readFileSync('/tmp/douyu-enc.json', 'utf8'));
const code = j.data['room11328146'];
const idx = code.indexOf('function ub98484234');
let depth = 0, inStr = false, esc = false, inLineComment = false, inBlockComment = false;
for (let i = 0; i < idx; i++) {
  const c = code[i], n = code[i + 1];
  if (inLineComment) { if (c === '\n') inLineComment = false; continue; }
  if (inBlockComment) { if (c === '*' && n === '/') { inBlockComment = false; i++; } continue; }
  if (inStr) {
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === inStr) inStr = false;
    continue;
  }
  if (c === '/' && n === '/') { inLineComment = true; i++; continue; }
  if (c === '/' && n === '*') { inBlockComment = true; i++; continue; }
  if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
  if (c === '{') depth++;
  else if (c === '}') depth--;
}
console.log('brace depth at ub98484234 declaration:', depth);
console.log('preceding 120 chars:', JSON.stringify(code.slice(Math.max(0, idx - 120), idx)));
console.log('total length:', code.length);
console.log('count of "function ":', (code.match(/function /g) || []).length);
console.log('starts with:', JSON.stringify(code.slice(0, 80)));
