#!/usr/bin/env node
// Render promo assets for the Reddit app listing from real gameplay of the sample games:
//   promo/featuring.mp4   1500x1000 video (3:2) (featuring asset)
//   promo/fallback.gif    1500x1000 animated GIF (3:2) (fallback asset)
//   promo/tile.png        560x256 still (tile image)
//   promo/icon.png        1024x1024 (promotional icon, from assets/icon.png)
// Usage: node scripts/promo-assets.js [--frames-only]  (--frames-only writes a contact sheet to check the clips)
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import releaseVariant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { QuickJSGameExecutor } from '../src/shared/game-runner-common.js';
import { ConsoleState } from '../src/shared/console-state.js';
import { ConsoleRenderer } from '../src/shared/console-renderer.js';
import { BITMAP_FONT } from '../src/shared/bitmap-font.js';

const OUT = 'promo';
const FPS = 30;          // video rate; games run at 60, every other frame is kept
const W = 1500, H = 1000;

// Each clip presses start, then a small bot reads the game's own `gameState` every frame and
// steers, so the footage shows real play instead of the explorer walking into the first pit.
// `skip` frames (title, get ready) aren't shown.
const PLATFORMER_BOT = `
var __jump = 0, __fire = 0;
function __bot() {
  var g = gameState, p = g.player, out = { right: true };
  function tile(x, y) { var row = g.tilemap[Math.floor(y / 8)]; return row ? (row[Math.floor(x / 8)] || 0) : 0; }
  var feet = p.y + PLAYER_HEIGHT, front = p.x + 8;
  var pit = !isSolid(tile(front + 6, feet + 2)) && !isSolid(tile(front + 14, feet + 2));
  var spikes = [front + 4, front + 12].some(function (x) { return tile(x, feet + 2) === TILE_SPIKES || tile(x, feet - 2) === TILE_SPIKES; });
  var wall = isSolid(tile(front + 4, p.y + 4)) || isSolid(tile(front + 4, p.y + 12));
  var foes = g.enemies.concat(g.bats || []).filter(function (e) { return e.health > 0 && e.x > p.x - 4; });
  var near = foes.some(function (e) { return e.x - p.x < 26 && Math.abs(e.y - (p.y + 8)) < 14; });
  var inRange = foes.some(function (e) { return e.x - p.x < 70 && Math.abs(e.y - (p.y + 8)) < 10; });
  if (p.onGround && __jump <= 0 && (pit || spikes || wall || near)) __jump = 18;
  if (__jump > 0) { __jump--; out.up = true; } else if (__jump > -2) { __jump--; }
  if (inRange && __fire <= 0) { out.a = true; __fire = 24; } else { __fire--; }
  return out;
}`;

const PONG_BOT = `
function __bot() {
  var g = gameState, b = g.ball, p = g.player;
  if (!b) return {};
  // aim a little off-centre so the returns come back at an angle
  var target = b.y + 2 - (p.y + PADDLE_HEIGHT / 2) + (b.dy > 0 ? -5 : 5);
  if (b.dx > 0) target = (FIELD_TOP + FIELD_BOTTOM) / 2 - (p.y + PADDLE_HEIGHT / 2);
  return target > 3 ? { down: true } : target < -3 ? { up: true } : {};
}`;

const CLIPS = [
  {
    file: 'src/shared/test-games/platformer.js',
    start: [[60, {}], [6, { a: true }], [9, {}]],
    bot: PLATFORMER_BOT,
    skip: 75,
    seconds: 8,
  },
  {
    file: 'src/shared/test-games/pong.js',
    start: [[60, {}], [6, { a: true }], [9, {}]],
    bot: PONG_BOT,
    skip: 100,
    seconds: 6,
  },
];

// --- run games -------------------------------------------------------------

async function recordClip(QuickJS, clip) {
  const runtime = QuickJS.newRuntime();
  const vm = runtime.newContext();
  const executor = new QuickJSGameExecutor(vm, QuickJS);
  const { resources, updateHandle } = executor.loadGameCode(readFileSync(clip.file, 'utf8'));
  const state = new ConsoleState(resources);
  const renderer = new ConsoleRenderer();

  const scripted = clip.start.flatMap(([n, buttons]) => Array(n).fill(buttons));
  const wanted = clip.skip + clip.seconds * 60;
  vm.unwrapResult(vm.evalCode(clip.bot)).dispose();
  const botInput = () => {
    const handle = vm.unwrapResult(vm.evalCode('JSON.stringify(__bot())'));
    const buttons = JSON.parse(vm.getString(handle));
    handle.dispose();
    return buttons;
  };

  const frames = [];
  let prev = {};
  for (let f = 0; f < wanted; f++) {
    const buttons = f < scripted.length ? scripted[f] : botInput();
    const result = executor.callUpdate(updateHandle, 1 / 60, QuickJSGameExecutor.createInputState(buttons, prev));
    prev = buttons;
    state.apply(result);
    if (f >= clip.skip && (f - clip.skip) % (60 / FPS) === 0) {
      renderer.loadResources(resources.sprites, state.palette);
      frames.push(renderer.render(state).slice());
    }
  }
  updateHandle.dispose();
  vm.dispose();
  runtime.dispose();
  return frames;
}

// --- drawing into an RGB buffer -----------------------------------------------

function canvas(w, h) {
  return { w, h, px: Buffer.alloc(w * h * 3) };
}

function rect(c, x, y, w, h, [r, g, b]) {
  for (let yy = Math.max(0, y); yy < Math.min(c.h, y + h); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(c.w, x + w); xx++) {
      const i = (yy * c.w + xx) * 3;
      c.px[i] = r; c.px[i + 1] = g; c.px[i + 2] = b;
    }
  }
}

function hex(h) {
  return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
}

// Deep purple gradient with a few pixel stars, matching the console's night-sky look
function background(c, keepClear = []) {
  const top = hex('#140b2e'), bottom = hex('#3b1457');
  for (let y = 0; y < c.h; y++) {
    const t = y / (c.h - 1);
    const col = top.map((v, i) => Math.round(v + (bottom[i] - v) * t));
    rect(c, 0, y, c.w, 1, col);
  }
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const unit = Math.round(c.w / 240);
  for (let i = 0; i < 90; i++) {
    const x = Math.floor(rand() * c.w / unit) * unit;
    const y = Math.floor(rand() * c.h * 0.9 / unit) * unit;
    const color = rand() < 0.2 ? hex('#ffd866') : hex('#8f7bd1');
    // no stars between the letters
    if (keepClear.some(r => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h)) continue;
    rect(c, x, y, unit, unit, color);
  }
}

function text(c, str, x, y, scale, color, shadow = hex('#000000')) {
  for (const pass of shadow ? [shadow, color] : [color]) {
    const off = pass === shadow ? Math.max(1, Math.round(scale / 2)) : 0;
    [...str].forEach((ch, n) => {
      const glyph = BITMAP_FONT[ch.toUpperCase()];
      if (!glyph) return;
      for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
          if ((glyph[row] >> (7 - col)) & 1) {
            rect(c, x + (n * 8 + col) * scale + off, y + row * scale + off, scale, scale, pass);
          }
        }
      }
    });
  }
}

const textWidth = (str, scale) => str.length * 8 * scale;

// The game screen scaled up with nearest neighbour inside a chunky bezel
function screenFrame(c, x, y, scale) {
  const size = 128 * scale, b = Math.round(scale * 3);
  rect(c, x - b * 2, y - b * 2, size + b * 4, size + b * 4, hex('#0b0618'));
  rect(c, x - b, y - b, size + b * 2, size + b * 2, hex('#5a4a86'));
}

function blitGame(c, rgba, x, y, scale) {
  for (let sy = 0; sy < 128; sy++) {
    for (let sx = 0; sx < 128; sx++) {
      const i = (sy * 128 + sx) * 4;
      rect(c, x + sx * scale, y + sy * scale, scale, scale, [rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }
}

function copy(c) {
  return { w: c.w, h: c.h, px: Buffer.from(c.px) };
}

// --- layouts -----------------------------------------------------------------

// Game on the left, name and pitch on the right. The listing shows this cropped to a
// card, so everything stays within the middle 90%.
const TAGLINE = ['DESCRIBE A GAME.', 'AI BUILDS IT.', 'PLAY IT. SHARE IT.'];

function landscapeLayout(w, h, { tagline = true } = {}) {
  const c = canvas(w, h);
  const scale = Math.floor((h * 0.78) / 128);
  const gx = Math.round(w * 0.08), gy = Math.round((h - 128 * scale) / 2);

  const tx = gx + 128 * scale + Math.round(w * 0.06);
  const room = w * 0.94 - tx;
  const big = Math.floor(room / textWidth('RES-9000', 1));
  const small = Math.max(2, Math.floor(big * 0.38));
  const lines = tagline ? TAGLINE : [];
  const gap = Math.round(h * 0.06), lineStep = 8 * small + small * 4;
  const blockH = 8 * big + (lines.length ? gap + lines.length * lineStep : 0);
  let ty = Math.round((h - blockH) / 2);

  background(c, [{ x: tx - big * 2, y: ty - big * 2, w: w - tx + big * 2, h: blockH + big * 4 }]);
  screenFrame(c, gx, gy, scale);
  text(c, 'RES-9000', tx, ty, big, hex('#ffd866'));
  ty += 8 * big + gap;
  for (const line of lines) {
    text(c, line, tx, ty, small, hex('#ffffff'));
    ty += lineStep;
  }
  return { base: c, gx, gy, scale };
}

function render(layout, frame) {
  const c = copy(layout.base);
  blitGame(c, frame, layout.gx, layout.gy, layout.scale);
  return c;
}

// --- output ------------------------------------------------------------------

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => (err += d));
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(`${cmd} failed: ${err.slice(-800)}`))));
    if (input) input(p.stdin);
  });
}

async function writeVideo(path, layout, frames, extraArgs) {
  await run('ffmpeg', [
    '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${layout.base.w}x${layout.base.h}`, '-r', String(FPS),
    '-i', '-', ...extraArgs, path,
  ], async (stdin) => {
    for (const f of frames) {
      const ok = stdin.write(render(layout, f).px);
      if (!ok) await new Promise(r => stdin.once('drain', r));
    }
    stdin.end();
  });
}

function savePng(path, c) {
  return run('ffmpeg', ['-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${c.w}x${c.h}`, '-i', '-', '-frames:v', '1', path],
    (stdin) => stdin.end(c.px));
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const QuickJS = await newQuickJSWASMModuleFromVariant(releaseVariant);
  const clips = [];
  for (const clip of CLIPS) clips.push(await recordClip(QuickJS, clip));
  const all = clips.flat();
  console.log(`Recorded ${clips.map(c => c.length).join(' + ')} frames`);

  if (process.argv.includes('--frames-only')) {
    // One frame per second of each clip, for checking what the scripted play looks like
    const picks = all.filter((_, i) => i % FPS === 0);
    const sheet = canvas(128 * 6, 128 * Math.ceil(picks.length / 6));
    picks.forEach((f, i) => blitGame(sheet, f, (i % 6) * 128, Math.floor(i / 6) * 128, 1));
    await savePng(`${OUT}/contact-sheet.png`, sheet);
    console.log(`Wrote ${OUT}/contact-sheet.png`);
    return;
  }

  const big = landscapeLayout(W, H);
  await writeVideo(`${OUT}/featuring.mp4`, big, all, [
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart',
  ]);
  console.log(`Wrote ${OUT}/featuring.mp4`);

  // GIF: 15 fps, platformer only so it stays a few MB
  const small = landscapeLayout(1500, 1000);
  const gifFrames = clips[0].filter((_, i) => i % 2 === 0);
  await writeVideo(`${OUT}/fallback.gif`, small, gifFrames, [
    '-filter_complex', `[0:v]setpts=N/(${FPS / 2}*TB),split[a][b];[a]palettegen=max_colors=64:stats_mode=full[p];[b][p]paletteuse=dither=none`,
    '-r', String(FPS / 2), '-loop', '0',
  ]);
  console.log(`Wrote ${OUT}/fallback.gif`);

  // Tile: a still from the middle of the platformer clip
  const tile = landscapeLayout(560, 256, { tagline: false });
  await savePng(`${OUT}/tile.png`, render(tile, clips[0][Math.floor(clips[0].length * 0.6)]));
  console.log(`Wrote ${OUT}/tile.png`);

  // Icon: the handheld from assets/icon.png, scaled up crisp and padded so a circle crop keeps it whole
  await run('magick', [
    'assets/icon.png', '-filter', 'point', '-resize', '350%',
    '-gravity', 'center', '-background', '#f3e7cf', '-extent', '1024x1024', `${OUT}/icon.png`,
  ]);
  console.log(`Wrote ${OUT}/icon.png`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
