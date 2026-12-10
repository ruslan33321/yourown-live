const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  RECORD_SETTING_DEFAULTS,
  applyRecordSetting,
} = require('../dist-electron/shared/recorder-settings.js');

test('defaults use follow-quality and a 20GB warning', () => {
  assert.equal(RECORD_SETTING_DEFAULTS.recordQualityMode, 'follow');
  assert.equal(RECORD_SETTING_DEFAULTS.recordDiskWarnGb, 20);
  assert.equal(RECORD_SETTING_DEFAULTS.recordDir, undefined);
});

test('setting a directory trims and keeps it', () => {
  const next = applyRecordSetting({}, { key: 'recordDir', value: '  /Users/x/rec  ' });
  assert.equal(next.recordDir, '/Users/x/rec');
});

test('blank directory clears back to the default', () => {
  const next = applyRecordSetting({ recordDir: '/rec' }, { key: 'recordDir', value: '   ' });
  assert.equal(next.recordDir, undefined);
});

test('invalid disk thresholds fall back to the default', () => {
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: -5 }).recordDiskWarnGb, 20);
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: 'abc' }).recordDiskWarnGb, 20);
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: 0 }).recordDiskWarnGb, 20);
});

test('valid disk thresholds are kept', () => {
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: 50 }).recordDiskWarnGb, 50);
  assert.equal(applyRecordSetting({}, { key: 'recordDiskWarnGb', value: '80' }).recordDiskWarnGb, 80);
});

test('quality mode accepts follow or a concrete id', () => {
  assert.equal(applyRecordSetting({}, { key: 'recordQualityMode', value: 'follow' }).recordQualityMode, 'follow');
  assert.equal(applyRecordSetting({}, { key: 'recordQualityMode', value: 'blue' }).recordQualityMode, 'blue');
});

test('empty quality mode falls back to follow', () => {
  assert.equal(
    applyRecordSetting({}, { key: 'recordQualityMode', value: '  ' }).recordQualityMode,
    'follow'
  );
});

test('apply does not mutate the input settings', () => {
  const input = { recordDir: '/a' };
  applyRecordSetting(input, { key: 'recordDir', value: '/b' });
  assert.equal(input.recordDir, '/a');
});

test('unknown keys are ignored', () => {
  const next = applyRecordSetting({ recordDir: '/a' }, { key: 'nope', value: 'x' });
  assert.equal(next.recordDir, '/a');
  assert.ok(!('nope' in next));
});

test('settings module stays renderer-safe', () => {
  const src = require('node:fs').readFileSync('src/shared/recorder-settings.ts', 'utf8');
  assert.ok(!/from 'node:/.test(src), 'must not import node builtins');
});
