#!/usr/bin/env node
// Records a complete playthrough of the show as an MP4 (720p by default, with voices, music and effects).
//
//   node scripts/record-gameplay.mjs --path alarm,ai,book,sleigh --out recordings/jezisek-404.mp4
//   ... --limit 60      stop after 60 s (quick test)
//   ... --height 1080   output size (default 720 = 1280×720)
//   ... --public-url https://…/   address shown under the QR code
//   ... --fast          minimal waiting: short lobby, 1 s of voting (~5 s per decision) (default mimics a live room, ~34 s per vote)
//
// How it works: starts the server in-process, opens the big screen in headless Chromium,
// captures frames via the DevTools screencast (with timestamps) and the show's own audio output
// via a MediaRecorder tap, drives the show like a presenter (lobby → votes → reveal → continue)
// with simulated phones, then muxes everything with ffmpeg. Requires Playwright + ffmpeg.
import { createRequire } from 'node:module';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { DECISIONS } from '../shared/model.js';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch { playwright = require(`${execSync('npm root -g').toString().trim()}/playwright`); }

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const PATH = opt('--path', 'alarm,ai,book,sleigh').split(',');
const OUT = path.resolve(opt('--out', 'recordings/jezisek-404-gameplay.mp4'));
const LIMIT = Number(opt('--limit', 0)) * 1000;
const WORK = path.resolve(opt('--work', path.join(path.dirname(OUT), '.capture')));
const PHONES = Number(opt('--phones', 350));
const HEIGHT = Number(opt('--height', 720));
const WIDTH = Math.round(HEIGHT * 16 / 9);
const SHARES = [0.66, 0.71, 0.61, 0.68];
// Waiting times (ms). --fast keeps only what is needed to read the question and see the reveal.
const FAST = args.includes('--fast');
const T = FAST
  ? { lobbySteps: 2, lobbyStep: 900, lobbyEnd: 400, question: 1000, voting: 1000, afterVote: 200, reveal: 3000 }
  : { lobbySteps: 7, lobbyStep: 1800, lobbyEnd: 1500, question: 4500, voting: 20000, afterVote: 2500, reveal: 7000 }; // winning share per decision (makes the reveal bars look real)

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(path.join(WORK, 'frames'), { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ---------------------------------------------------------------- server
const server = createServer({ persist: false, pin: '', publicUrl: opt('--public-url', 'https://jezisek404.cloud.run/') });
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const host = (cmd, arg = {}) => fetch(`${base}/api/host/${cmd}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(arg) }).then((r) => r.json());
const vote = (i, option) => fetch(`${base}/api/vote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: `rescuer${String(i).padStart(4, '0')}`, option }) });

// ---------------------------------------------------------------- browser
const browser = await playwright.chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
page.on('pageerror', (e) => log('page error:', e.message));
// Tap the show's audio output: everything that reaches the speakers is also recorded.
await page.addInitScript(() => {
  const orig = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = orig.call(this, dest, ...rest);
    try {
      if (dest instanceof AudioDestinationNode && !window.__tap) {
        const md = dest.context.createMediaStreamDestination();
        orig.call(this, md);
        const rec = new MediaRecorder(md.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 160000 });
        const chunks = [];
        rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        window.__tap = { rec, chunks, startedAt: 0 };
        rec.onstart = () => { window.__tap.startedAt = Date.now(); };
        rec.start(1000);
      }
    } catch (e) { window.__tapError = String(e); }
    return r;
  };
});

// ---------------------------------------------------------------- screencast capture
const frames = []; // [file, timestampSeconds]
const cdp = await page.context().newCDPSession(page);
let frameNo = 0;
cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
  const file = path.join(WORK, 'frames', `f${String(frameNo++).padStart(6, '0')}.jpg`);
  fs.writeFile(file, Buffer.from(data, 'base64'), () => {});
  frames.push([file, metadata.timestamp]);
  cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
});

await page.goto(`${base}/`);
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: WIDTH, maxHeight: HEIGHT, everyNthFrame: 1 });
await sleep(1200);
await page.mouse.click(960, 540); // "Click to enable sound" (a real user gesture arms the audio)
const clickedAt = Date.now() / 1000;
log('screen armed, recording…');

// ---------------------------------------------------------------- lobby: phones join
const t0 = Date.now();
const timeUp = () => LIMIT && Date.now() - t0 > LIMIT;
for (let k = 1; k <= T.lobbySteps && !timeUp(); k++) {
  const n = Math.round(PHONES * (k / T.lobbySteps) ** 0.8);
  await Promise.all([...Array(n)].map((_, i) => fetch(`${base}/api/state?cid=rescuer${String(i).padStart(4, '0')}`)));
  await sleep(T.lobbyStep);
}
await sleep(T.lobbyEnd);

// ---------------------------------------------------------------- the show
await host('start');
log('show started, path:', PATH.join(' → '));
let di = 0; let last = '';
while (!timeUp()) {
  const s = server.getShow();
  if (s.phase === 'playing' && s.sceneId !== last) { last = s.sceneId; log('scene', s.sceneId); }
  if (s.phase === 'decision') {
    const d = s.decision.id; const want = PATH[di]; const other = Object.keys(DECISIONS[d].options).find((o) => o !== want);
    log(`decision ${d}: audience picks "${want}"`);
    await sleep(T.question);                 // the question sinks in
    await host('openVote');
    const total = PHONES - 10 - Math.floor(Math.random() * 30);
    const order = [...Array(total)].map((_, i) => (i < Math.round(total * SHARES[di]) ? want : other)).sort(() => Math.random() - 0.5);
    const voteWindow = T.voting;
    for (let i = 0; i < total && !timeUp(); i++) {
      vote(i, order[i]);
      await sleep(voteWindow / total * (0.4 + 1.2 * (i / total)));   // fast at first, then the stragglers
    }
    await sleep(T.afterVote);
    await host('closeVote');
    await sleep(T.reveal);                   // drumroll + reveal
    await host('continue');
    di++;
  }
  if (s.phase === 'ended') { await sleep(13000); break; }
  await sleep(200);
}

// ---------------------------------------------------------------- stop & collect
await cdp.send('Page.stopScreencast');
const audio = await page.evaluate(async () => {
  const t = window.__tap; if (!t) return { error: window.__tapError || 'no audio tap' };
  await new Promise((r) => { t.rec.onstop = r; t.rec.stop(); });
  const buf = await new Blob(t.chunks, { type: 'audio/webm' }).arrayBuffer();
  let bin = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return { b64: btoa(bin), startedAt: t.startedAt / 1000 };
});
await browser.close(); server.close();
await sleep(500);
log(`captured ${frames.length} frames over ${(frames.at(-1)[1] - frames[0][1]).toFixed(0)} s`);
if (audio.error) throw new Error(audio.error);
const audioFile = path.join(WORK, 'audio.webm');
fs.writeFileSync(audioFile, Buffer.from(audio.b64, 'base64'));

// ---------------------------------------------------------------- assemble
// Constant 30 fps timeline from the variable-rate screencast frames; start just after the click.
const start = clickedAt + 0.4;
const usable = frames.filter(([, t]) => t >= start - 1);
const list = [];
for (let i = 0; i < usable.length; i++) {
  const [file, t] = usable[i];
  const next = usable[i + 1]?.[1] ?? t + 1 / 30;
  const from = Math.max(t, start);
  if (next <= start) continue;
  list.push(`file '${file}'\nduration ${(next - from).toFixed(4)}`);
}
list.push(`file '${usable.at(-1)[0]}'`);
fs.writeFileSync(path.join(WORK, 'frames.txt'), list.join('\n'));
const audioOffset = audio.startedAt - start; // seconds the audio started after the video start
const audioArgs = audioOffset >= 0
  ? ['-itsoffset', audioOffset.toFixed(3), '-i', audioFile]
  : ['-ss', (-audioOffset).toFixed(3), '-i', audioFile];
log(`encoding (audio offset ${audioOffset.toFixed(2)} s)…`);
const ff = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(WORK, 'frames.txt'), ...audioArgs,
  '-map', '0:v', '-map', '1:a', '-vf', `fps=30,scale=${WIDTH}:${HEIGHT}:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-tune', 'animation',
  '-c:a', 'aac', '-b:a', '160k', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-shortest', '-movflags', '+faststart', OUT], { stdio: 'inherit' });
if (ff.status !== 0) throw new Error('ffmpeg failed');
log(`✅ ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB)`);
if (!args.includes('--keep')) fs.rmSync(WORK, { recursive: true, force: true });
