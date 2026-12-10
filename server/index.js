// Ježíšek 404 — show server. Zero runtime dependencies (Node 20+).
//   / , /screen  big-screen show (projector / broadcast feed)
//   /vote        phone voting page (audience, opened via the QR code)
//   /host        presenter control panel
//   /map         branching story map & rehearsal path table
// Live updates use Server-Sent Events; votes are plain POSTs. State is persisted to disk so a
// crashed/restarted server resumes exactly where the show was.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { newShow, reduce, publicView } from '../shared/show.js';
import { DECISIONS } from '../shared/model.js';

const require = createRequire(import.meta.url);
const QRCode = require('./vendor/qrcode/index.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createServer(opts = {}) {
  const PIN = opts.pin ?? process.env.HOST_PIN ?? '';
  const STATE_FILE = opts.stateFile ?? process.env.STATE_FILE ?? path.join(ROOT, 'data', 'show-state.json');
  const PUBLIC_URL = opts.publicUrl ?? process.env.PUBLIC_URL ?? '';
  const persist = opts.persist ?? true;

  let show = loadState() || newShow();
  /** deviceId -> option for the currently open decision */
  let votes = new Map();
  let voteDecisionKey = null;
  const clients = new Set(); // { res, role, cid }  live SSE connections
  const pollers = new Map();  // `${role}:${cid}` -> last poll time (clients behind proxies that buffer SSE)
  let broadcastTimer = null;
  let rev = 1;                // version of the live state; clients ignore anything older than what they have
  const touch = () => { rev++; };

  function loadState() {
    if (!persist) return null;
    try {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (saved && saved.phase) return { ...saved, paused: true }; // resume paused after a restart
    } catch { /* first run */ }
    return null;
  }
  function saveState() {
    if (!persist) return;
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(show));
      fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
    } catch (e) { console.error('Could not save state', e.message); }
  }

  function tally() {
    if (!show.decision) return;
    const counts = Object.fromEntries(Object.keys(DECISIONS[show.decision.id].options).map((o) => [o, 0]));
    for (const v of votes.values()) if (v in counts) counts[v]++;
    show = { ...show, decision: { ...show.decision, counts } };
    touch();
  }

  function apply(cmd, arg) {
    const before = show;
    show = reduce(show, cmd, arg);
    if (cmd === 'openVote' && show.phase === 'voting') { votes = new Map(); voteDecisionKey = `${show.decision.id}:${show.decision.openedAt}`; }
    if (show !== before) { touch(); saveState(); broadcast(true); }
    return show;
  }

  function viewFor(role) {
    if (role === 'host') return { ...publicView(show, { withCounts: true }), rev, clients: counts(), pinRequired: !!PIN };
    if (role === 'screen') return { ...publicView(show, { withCounts: false }), rev, phones: counts().phone };
    return { ...publicView(show), rev }; // phone
  }
  /** Unique connected clients per role: live SSE connections plus clients that polled in the last 8 s. */
  function counts() {
    const seen = { phone: new Set(), screen: new Set(), host: new Set(), preview: new Set() };
    let anon = 0;
    for (const cl of clients) seen[cl.role]?.add(cl.cid || `anon${anon++}`);
    const now = Date.now();
    for (const [k, t] of pollers) {
      if (now - t > 8000) { pollers.delete(k); continue; }
      const i = k.indexOf(':'); seen[k.slice(0, i)]?.add(k.slice(i + 1));
    }
    return Object.fromEntries(Object.entries(seen).map(([r, set]) => [r, set.size]));
  }

  // Broadcast immediately for state changes; throttle the frequent vote-count updates.
  function broadcast(immediate) {
    if (immediate) { clearTimeout(broadcastTimer); broadcastTimer = null; send(); return; }
    if (!broadcastTimer) broadcastTimer = setTimeout(() => { broadcastTimer = null; send(); }, 400);
  }
  function send() {
    const cache = {};
    for (const cl of clients) {
      const r = cl.role === 'preview' ? 'screen' : cl.role;
      const data = cache[r] ||= `event: state\ndata: ${JSON.stringify(viewFor(r))}\n\n`;
      cl.res.write(data);
    }
  }
  // Heartbeat as a real event so clients can tell a live stream from one a proxy is holding back.
  const heartbeat = setInterval(() => { for (const cl of clients) cl.res.write(`event: ping\ndata: ${rev}\n\n`); }, 10000);

  // ---------------------------------------------------------------- http
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;

      if (p === '/api/events' && req.method === 'GET') {
        const role = ['host', 'screen', 'phone'].includes(url.searchParams.get('role')) ? url.searchParams.get('role') : 'phone';
        if (role !== 'phone' && !pinOk(url.searchParams.get('pin'))) return json(res, 401, { error: 'PIN required' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        // 2 KB of padding: some proxies hold back the first bytes of a response before forwarding anything.
        res.write(`:${' '.repeat(2048)}\nretry: 2000\n\n`);
        const cl = { res, role: role === 'screen' && url.searchParams.has('preview') ? 'preview' : role, cid: cidOf(url) };
        clients.add(cl);
        touch();
        res.write(`event: state\ndata: ${JSON.stringify(viewFor(role))}\n\n`); // role 'screen' also serves previews
        req.on('close', () => { clients.delete(cl); touch(); broadcast(false); });
        broadcast(false);
        return;
      }

      // Polling fallback for networks whose proxies buffer the live stream.
      if (p === '/api/state' && req.method === 'GET') {
        const asked = url.searchParams.get('role');
        const role = ['host', 'screen'].includes(asked) ? asked : 'phone';
        if (role !== 'phone' && !pinOk(url.searchParams.get('pin'))) return json(res, 401, { error: 'PIN required' });
        const cid = cidOf(url);
        if (cid) {
          const key = `${role === 'screen' && url.searchParams.has('preview') ? 'preview' : role}:${cid}`;
          if (!pollers.has(key)) { touch(); broadcast(false); } // a new client joined: update the counters on screen/host
          pollers.set(key, Date.now());
        }
        return json(res, 200, viewFor(role));
      }

      if (p === '/api/vote' && req.method === 'POST') {
        const body = await readJson(req);
        if (show.phase !== 'voting') return json(res, 409, { error: 'Voting is closed' });
        const id = String(body.deviceId || '').slice(0, 64);
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return json(res, 400, { error: 'Bad device id' });
        if (!DECISIONS[show.decision.id].options[body.option]) return json(res, 400, { error: 'Bad option' });
        if (body.decision && body.decision !== show.decision.id) return json(res, 409, { error: 'Stale decision' });
        if (votes.size > 5000 && !votes.has(id)) return json(res, 429, { error: 'Too many voters' });
        votes.set(id, body.option);
        tally();
        broadcast(false);
        return json(res, 200, { ok: true, option: body.option, decision: show.decision.id, key: voteDecisionKey });
      }

      if (p.startsWith('/api/host/') && req.method === 'POST') {
        if (!pinOk(req.headers['x-host-pin'])) return json(res, 401, { error: 'Wrong PIN' });
        const cmd = p.slice('/api/host/'.length);
        const arg = await readJson(req);
        if (cmd === 'closeVote') { tally(); }
        apply(cmd, arg);
        return json(res, 200, viewFor('host'));
      }

      // The screen reports playback progress / scene end (PIN-protected like the host).
      if (p === '/api/screen' && req.method === 'POST') {
        if (!pinOk(req.headers['x-host-pin'])) return json(res, 401, { error: 'Wrong PIN' });
        const arg = await readJson(req);
        if (arg.type === 'ended') apply('sceneEnded', { sceneRun: arg.sceneRun });
        else if (arg.type === 'progress') { const b = show; show = reduce(show, 'progress', arg); if (b !== show) { touch(); saveState(); broadcastHostOnly(); } }
        return json(res, 200, { ok: true });
      }

      if (p === '/api/qr.svg') {
        const target = url.searchParams.get('u') || `${publicUrlFor(req)}vote`;
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' });
        return res.end(qrSvg(target.slice(0, 300)));
      }

      if (p === '/api/config') return json(res, 200, { publicUrl: publicUrlFor(req), joinUrl: `${publicUrlFor(req)}vote`, pinRequired: !!PIN });
      if (p === '/healthz') return json(res, 200, { ok: true, phase: show.phase, clients: counts() });

      return serveStatic(p, res);
    } catch (e) {
      json(res, e.status || 500, { error: e.message });
    }
  });

  // Behind Cloud Run / a reverse proxy the request arrives as plain HTTP; trust the forwarded scheme.
  function publicUrlFor(req) {
    if (PUBLIC_URL) return PUBLIC_URL.endsWith('/') ? PUBLIC_URL : PUBLIC_URL + '/';
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}/`;
  }

  /** Persist state and close live connections (clients reconnect automatically). */
  server.shutdown = () => {
    saveState();
    for (const cl of clients) { try { cl.res.end(); } catch { /* ignore */ } }
    clients.clear();
    clearInterval(heartbeat);
    return new Promise((resolve) => server.close(() => resolve()));
  };

  function broadcastHostOnly() {
    const data = `event: state\ndata: ${JSON.stringify(viewFor('host'))}\n\n`;
    for (const cl of clients) if (cl.role === 'host') cl.res.write(data);
  }

  function cidOf(url) { const c = url.searchParams.get('cid') || ''; return /^[A-Za-z0-9_-]{4,64}$/.test(c) ? c : ''; }

  function pinOk(given) {
    if (!PIN) return true;
    const a = Buffer.from(String(given || '')); const b = Buffer.from(PIN);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  server.on('close', () => clearInterval(heartbeat));
  server.getShow = () => show;
  return server;
}

// ---------------------------------------------------------------- helpers
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 20000) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Bad JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// Strict policy: no eval, no inline scripts, no third-party code. The app needs none of them, so it also
// runs on locked-down corporate browsers that enforce the same rules.
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.md': 'text/markdown; charset=utf-8' };
const ROUTES = { '/': 'public/screen.html', '/vote': 'public/vote.html', '/screen': 'public/screen.html', '/host': 'public/host.html', '/map': 'public/map.html' };

function serveStatic(p, res) {
  let rel = ROUTES[p];
  if (!rel) {
    if (p.startsWith('/shared/')) rel = p.slice(1);
    else rel = 'public' + p;
  }
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) || rel.includes('..')) return json(res, 403, { error: 'Forbidden' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'Not found' });
    const ext = path.extname(file);
    const longCache = /\/(audio|video|img)\//.test(file);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': longCache ? 'public, max-age=86400' : 'no-cache', ...SECURITY_HEADERS });
    fs.createReadStream(file).pipe(res);
  });
}

export function qrSvg(text) {
  const qr = new QRCode(-1, 0 /* ErrorCorrectLevel.M */);
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const q = 2; // quiet zone
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 2 * q} ${n + 2 * q}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#111"/></svg>`;
}

// ---------------------------------------------------------------- main
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT) || 8080;
  const server = createServer();
  server.listen(port, () => {
    console.log(`\n🎄 Ježíšek 404 is running on port ${port}`);
    console.log(`   Screen : http://localhost:${port}/screen`);
    console.log(`   Host   : http://localhost:${port}/host`);
    console.log(`   Phones : ${process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/?$/, '/vote') : '(auto: <address the screen is opened with>/vote)'}`);
    console.log(`   Map    : http://localhost:${port}/map`);
    console.log(`   PIN    : ${process.env.HOST_PIN ? 'enabled' : 'disabled (set HOST_PIN for production)'} · state file: ${process.env.STATE_FILE || 'data/show-state.json'}\n`);
  });
  // Cloud Run / docker stop send SIGTERM: save the show state before exiting.
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      if (stopping) return; stopping = true;
      console.log(`${sig} received — saving state and shutting down`);
      const t = setTimeout(() => process.exit(0), 5000); t.unref();
      await server.shutdown();
      process.exit(0);
    });
  }
}
