#!/usr/bin/env node
// JamParty — แอปต่อคิวเพลงร่วมกันสำหรับใช้ในบ้าน (ไม่ต้องติดตั้งแพ็กเกจเพิ่ม)
// รัน:  node server.js     แล้วเปิด http://localhost:3000/host บนทีวี/คอม
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

let PORT = Number(process.env.PORT) || 3000; // ถ้าพอร์ตไม่ว่าง จะลองพอร์ตถัดไปเอง
const MAX_PER_GUEST = Number(process.env.MAX_PER_GUEST) || 3; // จำนวนเพลงที่รอคิวได้ต่อคน (0 = ไม่จำกัด)
const YT_KEY = process.env.YOUTUBE_API_KEY || ''; // ถ้าใส่ จะค้นหาเพลงด้วยชื่อได้
const HOST_PIN = process.env.HOST_PIN || ''; // ถ้าใส่ ต้องใช้ PIN เพื่อควบคุมหน้าจอ Host
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'jamparty-state.json');

// ---------- state ----------
let state = {
  nowPlaying: null, // { id, videoId, title, by, byId, addedAt }
  queue: [],
  history: [],
  paused: false,
  volume: 80,
};
try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  state = Object.assign(state, saved);
} catch (_) { /* first run */ }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DATA_FILE, JSON.stringify(state), () => {});
  }, 300);
}

// ---------- SSE ----------
const clients = new Set();
function publicState() {
  return {
    nowPlaying: state.nowPlaying,
    queue: state.queue,
    history: state.history.slice(0, 20),
    paused: state.paused,
    volume: state.volume,
    maxPerGuest: MAX_PER_GUEST,
    searchEnabled: !!YT_KEY,
    pinRequired: !!HOST_PIN,
  };
}
function broadcast(event = 'state', data = publicState()) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
function changed() { save(); broadcast(); }

// ---------- helpers ----------
function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${PORT}`);
    }
  }
  return out;
}

function parseVideoId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const h = u.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (h === 'youtu.be') return u.pathname.slice(1, 12) || null;
    if (h === 'youtube.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
      const m = u.pathname.match(/\/(shorts|embed|live|v)\/([\w-]{11})/);
      if (m) return m[2];
    }
  } catch (_) { /* not a url */ }
  return null;
}

async function fetchTitle(videoId) {
  try {
    const r = await fetch(
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!r.ok) return null;
    const j = await r.json();
    return { title: j.title, channel: j.author_name };
  } catch (_) { return null; }
}

async function ytSearch(q) {
  const url = new URL('https://www.googleapis.com/youtube/v3/search');
  url.search = new URLSearchParams({
    part: 'snippet', type: 'video', maxResults: '12', q, key: YT_KEY,
    videoEmbeddable: 'true', regionCode: 'TH',
  });
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('YouTube API error ' + r.status);
  const j = await r.json();
  return (j.items || []).map((it) => ({
    videoId: it.id.videoId,
    title: decodeEntities(it.snippet.title),
    channel: decodeEntities(it.snippet.channelTitle),
  }));
}
function decodeEntities(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (_) { resolve({}); } });
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function clean(s, n) { return String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n); }

function advance() {
  if (state.nowPlaying) {
    state.history.unshift(state.nowPlaying);
    state.history = state.history.slice(0, 50);
  }
  state.nowPlaying = state.queue.shift() || null;
  state.paused = false;
}

// ---------- routes ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

async function api(req, res, url) {
  const p = url.pathname;
  const isHostCall = p.startsWith('/api/host/');
  if (isHostCall && HOST_PIN && req.headers['x-host-pin'] !== HOST_PIN) {
    return send(res, 401, { error: 'PIN ไม่ถูกต้อง' });
  }

  if (p === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  if (p === '/api/state') return send(res, 200, publicState());
  if (p === '/api/info') return send(res, 200, { urls: lanUrls(), port: PORT });

  if (p === '/api/search' && req.method === 'GET') {
    if (!YT_KEY) return send(res, 400, { error: 'ยังไม่ได้ตั้งค่า YOUTUBE_API_KEY — วางลิงก์ YouTube แทนได้' });
    const q = clean(url.searchParams.get('q'), 100);
    if (!q) return send(res, 200, { items: [] });
    try { return send(res, 200, { items: await ytSearch(q) }); }
    catch (e) { return send(res, 502, { error: 'ค้นหาไม่สำเร็จ: ' + e.message }); }
  }

  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  const body = await readBody(req);

  if (p === '/api/add') {
    const videoId = parseVideoId(body.videoId || body.url);
    if (!videoId) return send(res, 400, { error: 'ลิงก์ YouTube ไม่ถูกต้อง' });
    const by = clean(body.name, 30) || 'ไม่ระบุชื่อ';
    const byId = clean(body.guestId, 64);
    if (MAX_PER_GUEST > 0 && byId) {
      const mine = state.queue.filter((s) => s.byId === byId).length;
      if (mine >= MAX_PER_GUEST) return send(res, 429, { error: `คุณมีเพลงรอคิวครบ ${MAX_PER_GUEST} เพลงแล้ว รอให้เล่นก่อนนะ` });
    }
    if (state.queue.some((s) => s.videoId === videoId) || state.nowPlaying?.videoId === videoId) {
      return send(res, 409, { error: 'เพลงนี้อยู่ในคิวแล้ว' });
    }
    let title = clean(body.title, 200);
    let channel = clean(body.channel, 100);
    if (!title) {
      const info = await fetchTitle(videoId);
      title = info?.title || `YouTube ${videoId}`;
      channel = info?.channel || '';
    }
    const song = { id: crypto.randomUUID(), videoId, title, channel, by, byId, addedAt: Date.now(), likes: [] };
    if (!state.nowPlaying) state.nowPlaying = song; else state.queue.push(song);
    changed();
    return send(res, 200, { ok: true, song });
  }

  if (p === '/api/like') {
    const s = state.queue.find((x) => x.id === body.id);
    const gid = clean(body.guestId, 64);
    if (!s || !gid) return send(res, 404, { error: 'ไม่พบเพลง' });
    s.likes = s.likes || [];
    const i = s.likes.indexOf(gid);
    if (i >= 0) s.likes.splice(i, 1); else s.likes.push(gid);
    changed();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/remove') { // แขกลบเพลงของตัวเอง
    const i = state.queue.findIndex((x) => x.id === body.id && x.byId && x.byId === body.guestId);
    if (i < 0) return send(res, 403, { error: 'ลบได้เฉพาะเพลงของตัวเอง' });
    state.queue.splice(i, 1);
    changed();
    return send(res, 200, { ok: true });
  }

  // ----- host controls -----
  if (p === '/api/host/check') return send(res, 200, { ok: true });
  if (p === '/api/host/next') {
    // กันการข้ามซ้ำ: ถ้าส่ง currentId มาแล้วไม่ตรงเพลงปัจจุบัน ไม่ต้องทำอะไร
    if (body.currentId && state.nowPlaying?.id !== body.currentId) return send(res, 200, { ok: true });
    advance(); changed(); return send(res, 200, { ok: true });
  }
  if (p === '/api/host/pause') { state.paused = !!body.paused; changed(); return send(res, 200, { ok: true }); }
  if (p === '/api/host/volume') { state.volume = Math.max(0, Math.min(100, Number(body.volume) || 0)); changed(); return send(res, 200, { ok: true }); }
  if (p === '/api/host/remove') { state.queue = state.queue.filter((x) => x.id !== body.id); changed(); return send(res, 200, { ok: true }); }
  if (p === '/api/host/playnow') {
    const i = state.queue.findIndex((x) => x.id === body.id);
    if (i >= 0) { const [s] = state.queue.splice(i, 1); state.queue.unshift(s); advance(); changed(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/host/move') {
    const i = state.queue.findIndex((x) => x.id === body.id);
    const j = i + (body.dir === 'up' ? -1 : 1);
    if (i >= 0 && j >= 0 && j < state.queue.length) {
      [state.queue[i], state.queue[j]] = [state.queue[j], state.queue[i]];
      changed();
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/host/shuffle') {
    for (let i = state.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [state.queue[i], state.queue[j]] = [state.queue[j], state.queue[i]];
    }
    changed(); return send(res, 200, { ok: true });
  }
  if (p === '/api/host/sortlikes') {
    state.queue.sort((a, b) => (b.likes?.length || 0) - (a.likes?.length || 0) || a.addedAt - b.addedAt);
    changed(); return send(res, 200, { ok: true });
  }
  if (p === '/api/host/clear') { state.queue = []; changed(); return send(res, 200, { ok: true }); }
  if (p === '/api/host/replay') {
    const h = state.history.find((x) => x.id === body.id);
    if (h) state.queue.push({ ...h, id: crypto.randomUUID(), addedAt: Date.now(), likes: [] });
    changed(); return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    try { return await api(req, res, url); }
    catch (e) { console.error(e); return send(res, 500, { error: 'server error' }); }
  }
  let file = url.pathname === '/' ? '/index.html' : url.pathname === '/host' ? '/host.html' : url.pathname;
  file = path.normalize(path.join(PUBLIC_DIR, file));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('ไม่พบหน้านี้'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

let tries = 0;
module.exports.ready = new Promise((resolve, reject) => {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && tries < 20) {
      console.log(`   พอร์ต ${PORT} ถูกใช้อยู่ → ลอง ${PORT + 1}`);
      tries++; PORT++;
      return server.listen(PORT, '0.0.0.0');
    }
    console.error('เปิดเซิร์ฟเวอร์ไม่ได้:', e.message);
    reject(e); process.exit(1);
  });
  server.on('listening', () => {
    console.log('\n🎵 JamParty พร้อมแล้ว!');
    console.log(`   หน้าจอ Host (ทีวี/คอม):  http://localhost:${PORT}/host`);
    for (const u of lanUrls()) console.log(`   ให้แขกเข้า (Wi-Fi เดียวกัน): ${u}`);
    console.log(YT_KEY ? '   ✓ เปิดการค้นหาเพลงด้วยชื่อ' : '   ℹ ยังไม่ได้ใส่ YOUTUBE_API_KEY — แขกต้องวางลิงก์ YouTube');
    console.log('');
    resolve(PORT);
  });
  server.listen(PORT, '0.0.0.0');
});
