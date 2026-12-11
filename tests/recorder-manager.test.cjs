const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  buildRecordingFileName,
  sanitizeFileNamePart,
  resolveRecordDir,
  toPartFileName,
  RECORD_FILE_SUFFIX,
  RECORD_PART_MARKER,
} = require('../dist-electron/shared/recorder.js');
const {
  scopeCookiesToHost,
  collectCookiesForUrl,
} = require('../dist-electron/main/recorder-manager.js');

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

test('preload exposes the recording api surface', () => {
  const src = require('node:fs').readFileSync('src/main/preload.ts', 'utf8');
  for (const name of [
    'startPaneRecording',
    'stopPaneRecording',
    'awaitPaneRecording',
    'getRecordingInfo',
    'openRecordingDir',
    'recoverPendingRecordings',
  ]) {
    assert.ok(src.includes(name), `preload missing ${name}`);
  }
});

test('main registers every recording IPC channel', () => {
  const src = require('node:fs').readFileSync('src/main/main.ts', 'utf8');
  for (const ch of [
    'livehub:recorder-start',
    'livehub:recorder-stop',
    'livehub:recorder-await',
    'livehub:recorder-info',
    'livehub:recorder-open-dir',
    'livehub:recorder-recover',
  ]) {
    assert.ok(src.includes(ch), `main.ts missing ${ch}`);
  }
});

test('quit path drains active recordings', () => {
  const src = require('node:fs').readFileSync('src/main/main.ts', 'utf8');
  assert.ok(
    src.includes('stopAllRecordings'),
    'shutdown must stop active recordings before exit'
  );
});

test('LivePane renders a recording toggle', () => {
  const src = require('node:fs').readFileSync('src/renderer/components/LivePane.tsx', 'utf8');
  assert.ok(src.includes('开始录制'), 'missing start-recording affordance');
  assert.ok(src.includes('停止录制'), 'missing stop-recording affordance');
  assert.ok(src.includes('startPaneRecording'), 'missing startPaneRecording call');
  assert.ok(src.includes('stopPaneRecording'), 'missing stopPaneRecording call');
});

test('quality is locked while recording', () => {
  const src = require('node:fs').readFileSync('src/renderer/components/LivePane.tsx', 'utf8');
  // Match the guard itself, not just a phrase that could live in a comment:
  // the picker handler must test the recording state and bail out.
  const handler = src.slice(src.indexOf('const handleSelectQuality'));
  const guard = handler.slice(0, handler.indexOf('const chosen'));
  assert.ok(
    /if \(recording\.active\)\s*\{[^}]*return;/.test(guard),
    'handleSelectQuality must return early while a take is running'
  );
});

test('recording stops when the stream source becomes HLS', () => {
  const src = require('node:fs').readFileSync('src/renderer/components/LivePane.tsx', 'utf8');
  // The stop path must actually call stopPaneRecording, not merely mention HLS.
  const idx = src.indexOf('当前源已切换为 HLS');
  assert.ok(idx > 0, 'HLS downgrade needs a message');
  const line = src.slice(src.lastIndexOf('\n', idx), src.indexOf('\n', idx));
  // Either the raw IPC call or the pane-level wrapper is fine; what matters is
  // that the branch actually stops the take rather than only reporting it.
  assert.ok(
    /stop(Pane)?Recording/.test(line),
    'the HLS branch must stop the take, not just report it: ' + line.trim()
  );
});

test('switching away from a recording pane asks for confirmation', () => {
  const src = require('node:fs').readFileSync('src/renderer/App.tsx', 'utf8');
  assert.ok(src.includes('recordingSwitchConfirm'), 'missing switch-away confirmation state');
});

test('recording manager exposes a directory usage check', () => {
  const src = require('node:fs').readFileSync('src/main/recorder-manager.ts', 'utf8');
  assert.ok(src.includes('getRecordDirUsage'), 'missing directory usage helper');
});

test('main exposes the recordings usage IPC channel', () => {
  const src = require('node:fs').readFileSync('src/main/main.ts', 'utf8');
  assert.ok(src.includes('livehub:recorder-usage'), 'missing usage IPC channel');
});

test('douyu signer runs remote scripts at page top level', () => {
  const src = require('node:fs').readFileSync('src/main/douyu-signer.ts', 'utf8');
  // The remote script declares `function ub98484234` at top level. Wrapping it in
  // an IIFE (or new Function) keeps the declaration local and the signer then
  // reports an empty signature forever. Verified by running against a real room.
  assert.ok(
    !/void \(function\(\)\{\\n\$\{jsCode\}/.test(src),
    'signing script must NOT be wrapped in an IIFE: its declarations would not reach global scope'
  );
  assert.ok(
    /const installScript = `\$\{bootstrap\}\\n\$\{jsCode\}\\nvoid 0`/.test(src),
    'signing script must be concatenated at top level and end with void 0'
  );
  assert.ok(
    /\$\{MD5_LIB\}\\nvoid 0/.test(src),
    'MD5 library must also run at top level and end with void 0'
  );
});

test('toPartFileName replaces the mp4 suffix with the marker', () => {
  assert.equal(toPartFileName('douyu_x_20261210_100012.mp4'), 'douyu_x_20261210_100012__rec.part');
  assert.equal(toPartFileName('bare'), `bare${RECORD_PART_MARKER}`);
  // Round trip: stripping the marker gives the final name back.
  const finalName = 'bilibili_y_20260105_090307.mp4';
  assert.equal(
    toPartFileName(finalName).slice(0, -RECORD_PART_MARKER.length),
    finalName.slice(0, -4)
  );
});

test('automatic quality fallback is refused while recording', () => {
  // The manual picker is already guarded, but the player can also downgrade on
  // its own when hardware decoding fails. That path changes the stream url
  // underneath a running take, so it must be refused the same way.
  const src = require('node:fs').readFileSync(
    'src/renderer/components/LivePane.tsx',
    'utf8'
  );

  const fallback = src.slice(src.indexOf('onFlvFallback={() => {'));
  const block = fallback.slice(0, fallback.indexOf('onAutoReconnect'));
  assert.ok(
    /if \(recording\.active\)/.test(block),
    'onFlvFallback must bail out while recording'
  );
  assert.ok(
    /录制中/.test(block),
    'the bail-out must tell the user why the fallback did not happen'
  );
});

test('SplitGrid forwards the recording settings to every pane', () => {
  // These props are optional, so dropping them compiles fine and the feature
  // silently stops working: quality pinning and the disk threshold both went
  // missing for a whole release that way.
  const src = require('node:fs').readFileSync(
    'src/renderer/components/SplitGrid.tsx',
    'utf8'
  );
  assert.ok(
    /recordSettings=\{recordSettings\}/.test(src),
    'SplitGrid must pass recordSettings down to LivePane'
  );
  // Both fields are built in one place, so neither can be dropped on its own.
  assert.ok(
    /qualityMode: settings\.recordQualityMode/.test(src) &&
      /diskWarnGb:[\s\S]{0,80}settings\.recordDiskWarnGb/.test(src),
    'recordSettings must carry both the quality mode and the disk threshold'
  );

  // LivePane must treat it as required: an optional prop is how the fields
  // went missing during an upstream merge without a typecheck failure.
  const livePane = require('node:fs').readFileSync(
    'src/renderer/components/LivePane.tsx',
    'utf8'
  );
  assert.ok(
    /recordSettings: PaneRecordSettings;/.test(livePane),
    'LivePane must require recordSettings (no question mark)'
  );
});

test('danmaku drops are counted, not silent', () => {
  // A busy room can exceed the per-slot batch ceiling; the old code evicted the
  // oldest message with no record, so viewers silently lost chat. The counter
  // must exist and the batch must carry it for the renderer to surface.
  const src = require('node:fs').readFileSync('src/main/danmaku-manager.ts', 'utf8');
  assert.ok(
    /droppedSinceReport/.test(src),
    'dropped messages must be counted'
  );
  assert.ok(
    /console\.warn\([\s\S]{0,200}?丢弃/.test(src),
    'a sustained overflow must be reported, not swallowed'
  );
  assert.ok(
    /MAX_PER_SLOT_BATCH\s*=\s*(\d+)/.test(src),
    'the batch ceiling should stay a named constant'
  );
  const m = src.match(/MAX_PER_SLOT_BATCH\s*=\s*(\d+)/);
  const cap = Number(m[1]);
  assert.ok(cap >= 20, 'ceiling should not shrink below the current 20: ' + cap);
  // The ceiling is meaningful only relative to the flush interval.
  assert.ok(
    /setTimeout\(\(\) => \{[\s\S]{0,200}?\}, (\d+)\)/.test(src),
    'flush delay should be explicit'
  );
});

test('byte sizes are formatted for humans', () => {
  const { formatBytes } = require('../dist-electron/shared/recorder.js');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5.8 * 1024 ** 2), '5.8 MB');
  assert.equal(formatBytes(12.3 * 1024 ** 3), '12.3 GB');
  // Negative or NaN must not produce "NaN GB" in the UI.
  assert.equal(formatBytes(-1), '0 B');
  assert.equal(formatBytes(Number.NaN), '0 B');
});

test('the cache directories are enumerated by name', () => {
  const src = require('node:fs').readFileSync('src/main/recorder-manager.ts', 'utf8');
  // Electron's cache folders are well-known names under userData; summing them
  // gives the number shown next to the recordings' size.
  for (const dir of ['Cache', 'Code Cache', 'GPUCache', 'GraphiteDawnCache']) {
    assert.ok(src.includes("'" + dir + "'"), 'missing cache directory: ' + dir);
  }
  assert.ok(
    /export async function getCacheUsage/.test(src),
    'missing getCacheUsage()'
  );
});

test('both sizes can be opened from the settings panel', () => {
  const preload = require('node:fs').readFileSync('src/main/preload.ts', 'utf8');
  assert.ok(
    preload.includes('openCacheDir'),
    'preload must expose openCacheDir next to openRecordingDir'
  );
  const types = require('node:fs').readFileSync('src/shared/types.ts', 'utf8');
  assert.ok(types.includes('getStorageUsage'), 'the API type needs getStorageUsage');
});

test('recording is refused when free space is below the warning threshold', () => {
  const { assessDiskSpace } = require('../dist-electron/main/recorder-manager.js');

  const GB = 1024 ** 3;
  // The default threshold is 20 GB; an hour of capture is a couple of GB.
  const low = assessDiskSpace({ freeBytes: 2 * GB, warnGb: 20 });
  assert.equal(low.ok, false);
  assert.ok(/空间/.test(low.message), 'message should mention space: ' + low.message);

  const fine = assessDiskSpace({ freeBytes: 50 * GB, warnGb: 20 });
  assert.equal(fine.ok, true);
  assert.equal(fine.message, undefined);

  // Threshold of 0 means the user turned the check off.
  const disabled = assessDiskSpace({ freeBytes: 0.5 * GB, warnGb: 0 });
  assert.equal(disabled.ok, true);

  // Unknown free space must not block recording.
  const unknown = assessDiskSpace({ freeBytes: null, warnGb: 20 });
  assert.equal(unknown.ok, true);
});

test('cookies are only sent to hosts their domain covers', () => {
  const douyuCookie = { name: 'dy', value: 'S1', domain: '.douyu.com' };
  const wwwCookie = { name: 'www', value: 'S2', domain: 'www.douyu.com' };
  const passportCookie = { name: 'pp', value: 'S3', domain: 'passport.douyu.com' };
  const exampleCookie = { name: 'ex', value: 'S4', domain: '.example.com' };

  // The stream CDN shares no domain with the platform, so it gets nothing.
  assert.equal(
    scopeCookiesToHost([douyuCookie, wwwCookie, exampleCookie], 'stream.edgesrv.com'),
    ''
  );
  assert.equal(scopeCookiesToHost([douyuCookie, wwwCookie], 'edgesrv.com'), '');

  // Unrelated domains never leak, in either direction.
  assert.equal(scopeCookiesToHost([douyuCookie], 'example.com'), '');
  assert.equal(scopeCookiesToHost([exampleCookie], 'www.douyu.com'), '');

  // A parent-domain cookie reaches its subdomains.
  assert.equal(scopeCookiesToHost([douyuCookie], 'www.douyu.com'), 'dy=S1');

  // Sibling subdomains stay isolated from each other.
  assert.equal(scopeCookiesToHost([passportCookie], 'www.douyu.com'), '');
  assert.equal(scopeCookiesToHost([wwwCookie], 'passport.douyu.com'), '');

  // Host-only cookies (no domain field) are already scoped by the jar.
  assert.equal(scopeCookiesToHost([{ name: 'h', value: 'S5' }], 'www.douyu.com'), 'h=S5');
});

test('the jar is queried by url, never by a derived domain', async () => {
  // This is where the leak lived: deriving "co.uk" from "a.co.uk" made the jar
  // hand back every cookie under that public suffix. A filter downstream
  // cannot undo that, so the query shape itself is the invariant.
  const seen = [];
  const jar = {
    async get(filter) {
      seen.push(filter);
      // Simulate a real jar: it only returns cookies covering the requested url.
      return [{ name: 'a', value: '1', domain: 'a.co.uk' }];
    },
  };
  await collectCookiesForUrl('https://a.co.uk/live/x.flv', jar);
  assert.equal(seen.length, 1);
  assert.ok('url' in seen[0], 'the jar must be queried by url');
  assert.ok(!('domain' in seen[0]), 'the jar must never be queried by a derived domain');
  assert.equal(seen[0].url, 'https://a.co.uk/live/x.flv');
});

test('collection drops cookies the jar returns for the wrong host', async () => {
  // Even if a jar misbehaves, the per-cookie check must hold the line.
  const jar = {
    async get() {
      return [
        { name: 'good', value: 'G', domain: 'www.douyu.com' },
        { name: 'sibling', value: 'S', domain: 'passport.douyu.com' },
        { name: 'foreign', value: 'F', domain: 'evil.example.com' },
      ];
    },
  };
  assert.equal(await collectCookiesForUrl('https://www.douyu.com/x.flv', jar), 'good=G');
});

test('an unparseable url yields no cookies at all', async () => {
  let queried = false;
  const jar = { async get() { queried = true; return []; } };
  assert.equal(await collectCookiesForUrl('not a url', jar), '');
  assert.equal(queried, false, 'must not query the jar for an invalid url');
});

test('part marker has a single source on the TS side', () => {
  const shared = require('node:fs').readFileSync('src/shared/recorder.ts', 'utf8');
  assert.ok(shared.includes("RECORD_PART_MARKER = '__rec.part'"), 'marker constant missing');

  // The manager must derive the name, not spell the marker out again: two
  // copies drift apart and recovery silently stops matching.
  const manager = require('node:fs').readFileSync('src/main/recorder-manager.ts', 'utf8');
  assert.ok(
    !manager.includes('__rec.part'),
    'recorder-manager.ts must use toPartFileName() instead of the literal marker'
  );
  assert.ok(manager.includes('toPartFileName'), 'manager should derive the part name');
});

test('part marker matches the Rust constant', () => {
  const rust = require('node:fs').readFileSync(
    'crates/livehub-core/src/recorder/session.rs',
    'utf8'
  );
  assert.ok(
    rust.includes('PART_MARKER: &str = "__rec.part"'),
    'Rust PART_MARKER drifted from the TS RECORD_PART_MARKER'
  );
});

test('recording directory can be chosen from settings', () => {
  const preload = require('node:fs').readFileSync('src/main/preload.ts', 'utf8');
  assert.ok(preload.includes('chooseRecordingDir'), 'preload missing chooseRecordingDir');
  const main = require('node:fs').readFileSync('src/main/main.ts', 'utf8');
  assert.ok(main.includes('livehub:recorder-choose-dir'), 'missing dir picker channel');
  assert.ok(main.includes('showOpenDialog'), 'picker must use the native dialog');
});

test('a bottom-left hotzone expands the collapsed sidebar', () => {
  const css = require('node:fs').readFileSync('src/renderer/styles/shell.css', 'utf8');
  assert.ok(css.includes('.sidebar-hotzone-region'), 'missing hotzone hit area');
  // Hidden by default, revealed when the pointer enters the corner region.
  assert.ok(/.sidebar-hotzone\s*\{[^}]*opacity:\s*0/.test(css), 'hotzone should start hidden');
  // The hover rule may be part of a selector list (with :focus-within).
  assert.ok(
    /\.sidebar-hotzone-region:hover \.sidebar-hotzone[^{]*\{[^}]*opacity:\s*1/.test(css),
    'hotzone should fade in when hovering its region'
  );
  // While hidden it must not swallow clicks meant for the video.
  assert.ok(
    /\.sidebar-hotzone\s*\{[^}]*pointer-events:\s*none/.test(css),
    'hidden hotzone must not capture pointer events'
  );

  const app = require('node:fs').readFileSync('src/renderer/App.tsx', 'utf8');
  assert.ok(app.includes('sidebar-hotzone-region'), 'App must render the hotzone');
  // Rendered in BOTH states: collapsing is also done from this corner, so the
  // control must not disappear exactly when the user wants to re-open.
  assert.ok(
    !/\{settings\.sidebarCollapsed && \(\s*<div className="sidebar-hotzone-region"/.test(app),
    'hotzone must not be gated on the collapsed state'
  );
  assert.ok(
    /sidebarCollapsed \? <PanelLeftOpen/.test(app),
    'icon should reflect the current state'
  );
  // Open sidebar would sit on top of the button without this offset.
  assert.ok(
    /left: calc\(var\(--sidebar-w\) \+ 16px\)/.test(css),
    'hotzone must clear the sidebar when it is open'
  );
});

test('sidebar shortcut defaults differ per platform', () => {
  const { defaultSidebarShortcut, formatSidebarShortcut } = require(
    '../dist-electron/shared/platforms.js'
  );
  // One default for every platform: Alt-style keys are not claimed by the
  // system the way Command+Shift+B is on macOS.
  assert.equal(defaultSidebarShortcut('darwin'), 'Alt+S');
  assert.equal(defaultSidebarShortcut('win32'), 'Alt+S');
  assert.equal(defaultSidebarShortcut('linux'), 'Alt+S');

  assert.equal(formatSidebarShortcut('Alt+X', 'darwin'), 'Option+X');
  assert.equal(formatSidebarShortcut('Alt+X', 'win32'), 'Alt+X');
  assert.equal(formatSidebarShortcut('Super+Shift+B', 'darwin'), 'Command+Shift+B');
  assert.equal(formatSidebarShortcut('', 'darwin'), '');
  assert.equal(formatSidebarShortcut(undefined, 'win32'), '');
});

test('sidebar toggle has a configurable shortcut', () => {
  const main = require('node:fs').readFileSync('src/main/main.ts', 'utf8');
  assert.ok(main.includes('livehub:set-sidebar-shortcut'), 'missing shortcut IPC');
  assert.ok(
    /sidebarShortcut/.test(main),
    'main.ts should track the sidebar shortcut like the boss key'
  );

  const types = require('node:fs').readFileSync('src/shared/types.ts', 'utf8');
  assert.ok(types.includes('sidebarShortcut?'), 'AppSettings should carry sidebarShortcut');
});

test('shared module must not import node builtins', () => {
  const src = require('node:fs').readFileSync('src/shared/recorder.ts', 'utf8');
  assert.ok(!/from 'node:/.test(src), 'shared/recorder.ts must stay renderer-safe');
  assert.ok(!/require\('node:/.test(src), 'shared/recorder.ts must stay renderer-safe');
});
