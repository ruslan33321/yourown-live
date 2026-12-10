const fs = require('fs');
const src = fs.readFileSync('src/main/douyu-signer.ts', 'utf8');
const start = src.indexOf('const MD5_LIB = `');
const end = src.indexOf('`;', start);
if (start < 0 || end < 0) { console.error('MD5_LIB not found'); process.exit(1); }
const body = src.slice(start + 'const MD5_LIB = `'.length, end);
fs.writeFileSync('scripts/diag-md5.js', body);
console.log('extracted', body.length, 'chars');
