const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DANMAKU_SPEED_MIN,
  DANMAKU_SPEED_MAX,
  clampDanmakuSpeed,
  clampDanmakuFontSize,
  computeEffectiveDanmakuFontSize,
  computeDanmakuBaseSpeed,
  computeDanmakuMaxLanes,
  reflowBulletsOnResize,
  stabilizeDanmakuLanes,
} = require('../dist-electron/shared/danmaku-layout.js');
const { applyCastRemoteCommandToSettings } = require('../dist-electron/shared/cast-command.js');

test('clampDanmakuSpeed & remote command support 0.4x..1.6x range with 1.0x centered', () => {
  assert.equal(DANMAKU_SPEED_MIN, 0.4);
  assert.equal(DANMAKU_SPEED_MAX, 1.6);
  assert.equal(clampDanmakuSpeed(0.1), 0.4);
  assert.equal(clampDanmakuSpeed(0.4), 0.4);
  assert.equal(clampDanmakuSpeed(1.0), 1.0);
  assert.equal(clampDanmakuSpeed(2.5), 1.6);
  assert.equal(clampDanmakuSpeed(Number.NaN), 1.0);
  assert.equal(clampDanmakuSpeed(undefined), 1.0);

  assert.equal(clampDanmakuFontSize(8), 12);
  assert.equal(clampDanmakuFontSize(18), 18);
  assert.equal(clampDanmakuFontSize(40), 28);

  const baseSettings = {
    layout: '1x2',
    sidebarCollapsed: false,
    alwaysOnTop: false,
    globalMuted: false,
    soloSlotIndex: null,
    autoHighestQuality: true,
    hideGiftEffects: true,
    danmakuEnabled: true,
    danmakuSpeed: 1,
    bossKeyShortcut: 'Alt+X',
    panes: [],
  };
  const updated = applyCastRemoteCommandToSettings(baseSettings, [], {
    type: 'update-danmaku-prefs',
    danmakuSpeed: 0.4,
  });
  assert.equal(updated.danmakuSpeed, 0.4);
});

test('computeEffectiveDanmakuFontSize preserves windowed size, scales up fullscreen, and honors explicit TV scale', () => {
  // Narrow split pane shrinks gently
  assert.equal(computeEffectiveDanmakuFontSize(400, 18), 13);

  // Normal windowed panes (560..1080px) preserve exact user fontSize
  assert.equal(computeEffectiveDanmakuFontSize(600, 18), 18);
  assert.equal(computeEffectiveDanmakuFontSize(800, 18), 18);
  assert.equal(computeEffectiveDanmakuFontSize(1080, 18), 18);

  // Wide / fullscreen viewports scale up smoothly and cap at 1.55x
  const f1080p = computeEffectiveDanmakuFontSize(1920, 18);
  const f2k = computeEffectiveDanmakuFontSize(2560, 18);
  const f4k = computeEffectiveDanmakuFontSize(3840, 18);
  const f8k = computeEffectiveDanmakuFontSize(7680, 18);
  assert.ok(f1080p >= 22 && f1080p <= 24, `expected 1080p font ~23px, got ${f1080p}`);
  assert.ok(f2k >= 25 && f2k <= 27, `expected 2K font ~26px, got ${f2k}`);
  assert.equal(f4k, 28);
  assert.equal(f8k, 28);

  // Explicit TV scale presets (1.15 / 1.45 / 1.8) remain distinct and are not double-scaled
  assert.equal(computeEffectiveDanmakuFontSize(1920, 18, 1.15), 21);
  assert.equal(computeEffectiveDanmakuFontSize(1920, 18, 1.45), 26);
  assert.equal(computeEffectiveDanmakuFontSize(2560, 18, 1.8), 32);
});

test('computeDanmakuBaseSpeed grows sublinearly, caps strictly on 2K/4K/8K, and keeps reading rate steady', () => {
  const desktopWidths = [480, 640, 800, 1040, 1536, 1920, 2560, 3440, 3840];

  for (const w of desktopWidths) {
    const effFont = computeEffectiveDanmakuFontSize(w, 18);
    const tenCharWidth = effFont * 10;
    const speed = computeDanmakuBaseSpeed(w, tenCharWidth, effFont);
    const charsPerSec = speed / effFont;

    assert.ok(
      charsPerSec >= 5.5 && charsPerSec <= 7.6,
      `width=${w}px produced ${charsPerSec.toFixed(2)} chars/sec (speed=${speed}, font=${effFont})`
    );
  }

  // Verify hard upper bound even on extreme 4K/8K displays with very long 40-char bullets
  const speed2k = computeDanmakuBaseSpeed(2560, 26 * 10, 26);
  const speed4k = computeDanmakuBaseSpeed(3840, 28 * 10, 28);
  const speed8kLong = computeDanmakuBaseSpeed(7680, 28 * 40, 28);
  assert.ok(speed2k <= 195, `2K 10-char speed should stay <= 195 px/s, got ${speed2k}`);
  assert.ok(speed4k <= 210, `4K 10-char speed should stay <= 210 px/s, got ${speed4k}`);
  assert.ok(speed8kLong <= 220, `8K 40-char speed should be strictly capped <= 220 px/s, got ${speed8kLong}`);

  // Slowest slider setting (0.4x) in 2K fullscreen must be noticeably slower than 1.0x windowed speed
  const windowed1x = computeDanmakuBaseSpeed(640, 18 * 10, 18) * 1.0;
  const fullscreen2kMin = speed2k * DANMAKU_SPEED_MIN;
  assert.ok(
    fullscreen2kMin < windowed1x * 0.75,
    `expected 2K min speed (${fullscreen2kMin}) to be well below windowed 1.0x (${windowed1x})`
  );
});

test('reflowBulletsOnResize remaps positions, updates speeds, prevents lane blocking and prevents same-lane collisions', () => {
  const prevW = 2560;
  const nextW = 640;
  const nextH = 360;
  const prevFont = computeEffectiveDanmakuFontSize(prevW, 18); // 26
  const nextFont = computeEffectiveDanmakuFontSize(nextW, 18); // 18
  const maxLanes = computeDanmakuMaxLanes(nextH, nextFont);

  // Two close bullets in lane 0 on 2560px fullscreen + one queued off right edge + one in overflow lane
  const b1 = {
    id: '1',
    lane: 0,
    x: 800,
    width: 260, // tail = 1060 on 2560px
    speedPxPerSec: computeDanmakuBaseSpeed(prevW, 260, prevFont),
  };
  const b2 = {
    id: '2',
    lane: 0,
    x: 1100, // 40px behind b1 on 2560px; naive 0.25x x-scaling would put x=275 < b1 new tail (200 + 180 = 380)!
    width: 260,
    speedPxPerSec: computeDanmakuBaseSpeed(prevW, 260, prevFont),
  };
  const bQueued = {
    id: '3',
    lane: 1,
    x: 2588, // 28px outside right edge
    width: 208,
    speedPxPerSec: computeDanmakuBaseSpeed(prevW, 208, prevFont),
  };
  const bOutOfLane = {
    id: '4',
    lane: maxLanes + 3,
    x: 1200,
    width: 208,
    speedPxPerSec: 180,
  };

  const { kept, dropped } = reflowBulletsOnResize(
    [b1, b2, bQueued, bOutOfLane],
    prevW,
    nextW,
    nextH,
    prevFont,
    nextFont
  );

  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].id, '4');
  assert.equal(kept.length, 3);

  // b1 mapped proportionally: 800 / 2560 * 640 = 200
  assert.equal(b1.x, 200);
  // b2 pushed behind b1's new tail + 20px gap so they never overlap on fullscreen exit
  assert.ok(
    b2.x >= b1.x + b1.width + 20,
    `expected b2.x (${b2.x}) >= b1 tail + 20 (${b1.x + b1.width + 20})`
  );
  // bQueued pulled right outside 640px edge (640 + 28 = 668) instead of stranded at 2588 blocking lane 1
  assert.equal(bQueued.x, 668);
  // Speeds immediately drop to windowed 640px pace
  assert.ok(b1.speedPxPerSec < 120, `expected windowed speed < 120, got ${b1.speedPxPerSec}`);
});

test('mixed-length same-lane bullets never overlap after 2560->640 exit AND first-frame sprite rebuild', () => {
  const prevW = 2560;
  const nextW = 640;
  const nextH = 360;
  const prevFont = computeEffectiveDanmakuFontSize(prevW, 18); // 26
  const nextFont = computeEffectiveDanmakuFontSize(nextW, 18); // 18

  // Short leading bullet ("66", ~1 char) ahead of long trailing bullet (~20 chars) in lane 0
  const shortLead = {
    id: 'short',
    lane: 0,
    x: 1200,
    width: 26,
    finalWidth18: 18,
    speedPxPerSec: computeDanmakuBaseSpeed(prevW, 26, prevFont),
  };
  const longTrail = {
    id: 'long',
    lane: 0,
    x: 1600,
    width: 520,
    finalWidth18: 360,
    speedPxPerSec: computeDanmakuBaseSpeed(prevW, 520, prevFont),
  };

  // 1) ResizeObserver reflow on fullscreen exit
  const afterResize = reflowBulletsOnResize(
    [shortLead, longTrail],
    prevW,
    nextW,
    nextH,
    prevFont,
    nextFont
  );
  assert.equal(afterResize.kept.length, 2);
  assert.equal(longTrail.speedPxPerSec, shortLead.speedPxPerSec);

  // 2) Simulate first rAF frame after resize: advance 1 frame, rebuild sprites with exact measured widths,
  //    recompute baseSpeed for rebuilt font, then run stabilizeDanmakuLanes before drawing
  const dt = 0.016;
  for (const b of afterResize.kept) {
    b.x -= b.speedPxPerSec * dt;
    b.width = b.finalWidth18;
    b.speedPxPerSec = computeDanmakuBaseSpeed(nextW, b.width, nextFont);
  }
  const afterSpriteRebuild = stabilizeDanmakuLanes(afterResize.kept, nextW, nextH, nextFont);
  assert.equal(afterSpriteRebuild.kept.length, 2);
  assert.equal(
    longTrail.speedPxPerSec,
    shortLead.speedPxPerSec,
    'trailing long bullet must stay speed-clamped after sprite rebuild'
  );

  // 3) Advance 16ms frames until shortLead exits screen; verify trailing bullet NEVER overlaps lead bullet
  for (let step = 0; step < 400; step++) {
    shortLead.x -= shortLead.speedPxPerSec * dt;
    longTrail.x -= longTrail.speedPxPerSec * dt;
    if (shortLead.x + shortLead.width <= 0) break;
    assert.ok(
      longTrail.x >= shortLead.x + shortLead.width + 19.5,
      `overlap detected at step ${step}: leadTail=${shortLead.x + shortLead.width}, trailX=${longTrail.x}`
    );
  }
});

test('height-only resize drops out-of-area lanes while preserving chronological FIFO order', () => {
  const w = 1280;
  const effFont = computeEffectiveDanmakuFontSize(w, 18); // 19
  const smallH = 90; // maxLanes = max(2, floor((90 - 14) / 27)) = 2 (lanes 0 and 1 survive)
  assert.equal(computeDanmakuMaxLanes(smallH, effFont), 2);

  const bullets = [
    { id: 't1-lane1', lane: 1, x: 500, width: 100, speedPxPerSec: 130 },
    { id: 't2-lane0', lane: 0, x: 600, width: 100, speedPxPerSec: 130 },
    { id: 't3-lane3-drop', lane: 3, x: 700, width: 100, speedPxPerSec: 130 },
    { id: 't4-lane1', lane: 1, x: 800, width: 100, speedPxPerSec: 130 },
    { id: 't5-lane0', lane: 0, x: 900, width: 100, speedPxPerSec: 130 },
  ];

  const { kept, dropped } = reflowBulletsOnResize(bullets, w, w, smallH, effFont, effFont);
  assert.deepEqual(
    dropped.map((b) => b.id),
    ['t3-lane3-drop']
  );
  assert.deepEqual(
    kept.map((b) => b.id),
    ['t1-lane1', 't2-lane0', 't4-lane1', 't5-lane0'],
    'height-only reflow must keep exact chronological FIFO order for capacity eviction'
  );
});
