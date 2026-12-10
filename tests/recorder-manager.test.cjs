const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  buildRecordingFileName,
  sanitizeFileNamePart,
  resolveRecordDir,
  RECORD_FILE_SUFFIX,
} = require('../dist-electron/shared/recorder.js');

test('sanitize strips path separators and reserved chars', () => {
  assert.equal(sanitizeFileNamePart('a/b\\c:d*e?f'), 'a_b_c_d_e_f');
});

test('sanitize strips angle brackets and pipes', () => {
  assert.equal(sanitizeFileNamePart('a<b>c|d"e'), 'a_b_c_d_e');
});

test('sanitize falls back for empty titles', () => {
  assert.equal(sanitizeFileNamePart(''), '未命名');
  assert.equal(sanitizeFileNamePart('   '), '未命名');
});

test('sanitize trims trailing dots and spaces (windows rules)', () => {
  assert.equal(sanitizeFileNamePart('  hello.  '), 'hello');
});

test('sanitize collapses runs of underscores', () => {
  assert.equal(sanitizeFileNamePart('a//b::c'), 'a_b_c');
});

test('filename includes platform, title and timestamp', () => {
  const name = buildRecordingFileName('douyu', '某个主播', new Date(2026, 11, 10, 10, 0, 12));
  assert.equal(name, 'douyu_某个主播_20261210_100012.mp4');
});

test('filename falls back when title empty', () => {
  const name = buildRecordingFileName('huya', '', new Date(2026, 11, 10, 10, 0, 12));
  assert.equal(name, 'huya_未命名_20261210_100012.mp4');
});

test('filename pads single digit months and seconds', () => {
  const name = buildRecordingFileName('bilibili', 'x', new Date(2026, 0, 5, 9, 3, 7));
  assert.equal(name, 'bilibili_x_20260105_090307.mp4');
});

test('record file suffix is used for the part marker contract', () => {
  assert.equal(RECORD_FILE_SUFFIX, '.mp4');
});

test('record dir falls back to videos subdir', () => {
  assert.equal(resolveRecordDir(undefined, '/Users/x/Videos'), '/Users/x/Videos/Your Own Live Recordings');
  assert.equal(resolveRecordDir('', '/Users/x/Videos'), '/Users/x/Videos/Your Own Live Recordings');
  assert.equal(resolveRecordDir('   ', '/Users/x/Videos'), '/Users/x/Videos/Your Own Live Recordings');
});

test('record dir keeps a configured path', () => {
  assert.equal(resolveRecordDir('/rec', '/Users/x/Videos'), '/rec');
  assert.equal(resolveRecordDir('/rec/', '/Users/x/Videos'), '/rec');
});

test('record dir normalizes windows separators', () => {
  assert.equal(resolveRecordDir('C:\\Users\\x\\rec', 'D:\\Videos'), 'C:/Users/x/rec');
});

test('shared module must not import node builtins', () => {
  const src = require('node:fs').readFileSync('src/shared/recorder.ts', 'utf8');
  assert.ok(!/from 'node:/.test(src), 'shared/recorder.ts must stay renderer-safe');
  assert.ok(!/require\('node:/.test(src), 'shared/recorder.ts must stay renderer-safe');
});
