'use strict';
/*
 * PvP Ice Arena - authoritative multiplayer server
 * ------------------------------------------------
 *  - WebSocket (ws://  or  wss:// behind Replit / Render / Railway / nginx, or direct TLS via SSL_KEY + SSL_CERT)
 *  - fixed 50 Hz simulation (DT = 0.02 s), one snapshot per tick per player
 *  - NO bots, NO player cap (MAX_PLAYERS=0 means unlimited)
 *  - one independent world per map ("default" ice arena, "statue")
 *  - kit selection before entering the game
 *  - rules are a 1:1 port of the offline server that lives inside the client extension
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { KITS, KIT_LIST, DEFAULT_KIT } = require('./kits');
const I = require('./items');

const PORT = +process.env.PORT || 8080;
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 0;        // 0 = unlimited
const MAPS_ENABLED = (process.env.MAPS || 'default,statue').split(',').map((s) => s.trim()).filter(Boolean);
const DT = 0.02;
const NS = 5;
const SNAP_EVERY = 2;                                      // snapshot every 2 ticks = 0.04 s per player (staggered); events are flushed every 0.02 s
const WEB_ID = 59;                                              // the client can render 5 remote players at once
const NEAR_EVENT = 100;                                    // events are only sent to players closer than this
const MAX_HP = 20;

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;   // ms, monotonic
const rad = (d) => d * Math.PI / 180;
const r1 = (n) => { const v = Math.round(n * 10) / 10; return Number.isFinite(v) ? v : 0; };
const r2 = (n) => { const v = Math.round(n * 100) / 100; return Number.isFinite(v) ? v : 0; };
const r3 = (n) => Math.round(n * 1000) / 1000;
const rnd = (a, b) => a + Math.random() * (b - a);

// ------------------------------------------------------------------------------------------ worlds
const MAPDEF = {
  default: { file: 'default.bin.gz', title: 'Ice Arena', spawn: { x: 56.5, y: 15, z: 60.5, yaw: 180 }, jr: [10, 24], skipType: 14 },
  statue: { file: 'statue.bin.gz', title: 'Statue', spawn: { x: 80.5, y: 3, z: 142.5, yaw: 180 }, jr: [1, 14], skipType: -1 },
};

function loadMap(name) {
  const def = MAPDEF[name];
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'maps', def.file)));
  const W = buf.readUInt32LE(0), D = buf.readUInt32LE(4), H = buf.readUInt32LE(8);
  return { name, title: def.title, def, W, D, H, base: new Uint8Array(buf.subarray(12)), };
}

class World {
  constructor(name) {
    const m = loadMap(name);
    Object.assign(this, m);
    this.grid = new Uint8Array(m.base);               // live blocks: 0 air, else ((type+1)&127)|128
    this.diff = new Map();                             // idx -> type (-1 = removed) for late joiners
    this.players = new Map();
    this.charges = []; this.pearls = []; this.arrows = [];
    this.nextCharge = 1; this.nextArrow = 1;
    this.events = [];                                  // {s: json string, x,y,z, ids}
    this.webs = new Set();                             // cobweb cells "i,j,k"
    this.piles = new Map(); this.nextPile = 1;         // shared loot piles
    this.peLast = 0; this.arLast = 0;
    this.tickN = 0;
  }
  idx(i, j, k) { return (k * this.W + i) * this.H + j; }
  inB(i, j, k) { return i >= 0 && i < this.W && k >= 0 && k < this.D && j >= 0 && j < this.H; }
  isSolid(i, j, k) { return this.inB(i, j, k) && (this.grid[(k * this.W + i) * this.H + j] & 128) !== 0; }
  typeAt(i, j, k) { const b = this.grid[this.idx(i, j, k)]; return (b & 128) ? ((b & 127) > 0 ? (b & 127) - 1 : 2) : -1; }
  collide(x, y, z) {
    for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) for (let c = 0; c < 3; c++)
      if (this.isSolid(Math.floor(x + (a ? 0.3 : -0.3)), Math.floor(y + I.CY[c]), Math.floor(z + (b ? 0.3 : -0.3)))) return true;
    return false;
  }
  // ------------------------------------------------ events
  emit(o, x, y, z, ids) { this.events.push({ s: JSON.stringify(o), x, y, z, ids: ids || null }); }
  emitAll(o) { this.events.push({ s: JSON.stringify(o), x: 0, y: 0, z: 0, ids: null, all: true }); }
  chat(m) { this.emitAll({ t: 'chat', m }); }
  chatTo(p, m) { send(p, { t: 'chat', m }); }
  inWeb(p) {
    if (!this.webs.size) return false;
    for (const dx of [-0.29, 0.29]) for (const dz of [-0.29, 0.29]) for (const dy of [0.1, 0.9, 1.6])
      if (this.webs.has(Math.floor(p.x + dx) + ',' + Math.floor(p.y + dy) + ',' + Math.floor(p.z + dz))) return true;
    return false;
  }
  resync(i, j, k, p) { if (this.inB(i, j, k)) send(p, { t: 'blk', i, j, k, ty: this.typeAt(i, j, k) }); }
}

const worlds = {};
for (const n of MAPS_ENABLED) if (MAPDEF[n]) worlds[n] = new World(n);
if (!Object.keys(worlds).length) { console.error('no valid maps in MAPS'); process.exit(1); }
const DEFAULT_MAP = worlds.default ? 'default' : Object.keys(worlds)[0];

// ------------------------------------------------------------------------------------------ players
let nextId = 1;
const PALETTE = [[255, 80, 80], [80, 140, 255], [90, 220, 110], [255, 190, 60], [190, 100, 255], [60, 220, 220], [255, 120, 200], [230, 230, 230]];
const allPlayers = new Set();

function send(p, o) { rawSend(p, JSON.stringify(o)); }
function rawSend(p, s) {
  const ws = p.ws;
  if (!ws || ws.readyState !== 1) return;
  if (ws.bufferedAmount > 4e6) { try { ws.terminate(); } catch (e) { /* */ } return; }
  ws.send(s);
}

function newPlayer(ws) {
  return {
    id: nextId++, ws, name: 'Player', color: PALETTE[Math.floor(Math.random() * PALETTE.length)], world: null, joined: false, kitId: DEFAULT_KIT,
    x: 0, y: 15, z: 0, yaw: 0, pitch: 0, vy: 0, kx: 0, kz: 0, lg: 0, lgx: 0, lgz: 0, gl: false, gvx: 0, gvy: 0, gvz: 0, fw: [],
    ground: true, crouch: false, sprint: false, mv: false, hp: MAX_HP, alive: false, inv: 0, keys: 0, held: 0, el: 0,
    fallTop: 15, fallDist: 0, snapNow: false, lastAtkT: 0, lastWind: 0, lastPearl: 0, bowT: 0, windAirUntil: 0, wbSafe: false, bq: [],
    eq: [0, 0, 0, 0], totems: 0, kills: 0, deaths: 0, lastAttacker: 0, lastAttackT: 0, deadAt: 0, dropSent: 0, dropChunks: 0,
    healTokens: 6, healT: now(), chatT: 0, msgBudget: 0, msgT: now(), lastFw: 0, crashT: 0, moved: 0,
    raw: {}, tally: {}, hist: [], allow: {}, invT: 0, throwT: 0, deathPos: [0, 0, 0], deathTally: null, looted: true, totemLock: 0, lastInT: now(), webKey: '', webProg: 0, webT: 0,
  };
}

function armorOf(p) { let pts = 0; for (let s = 0; s < 4; s++) if (p.eq[s]) pts += I.PIECE_PTS[p.eq[s] - 1][s]; return Math.min(0.8, pts * 0.04); }

function randSpawn(w, avoid) {
  const [jlo, jhi] = w.def.jr;
  for (let tr = 0; tr < 400; tr++) {
    const x = 2 + Math.floor(Math.random() * (w.W - 4)), z = 2 + Math.floor(Math.random() * (w.D - 4));
    let j = w.H - 3; while (j > 0 && !w.isSolid(x, j, z)) j--;
    if (j <= 0 || j >= w.H - 4 || j < jlo || j > jhi) continue;
    if (w.isSolid(x, j + 1, z) || w.isSolid(x, j + 2, z) || w.isSolid(x, j + 3, z)) continue;
    if (w.def.skipType >= 0 && w.typeAt(x, j, z) === w.def.skipType) continue;
    let ok = true;
    for (const q of w.players.values()) if (q.alive && q !== avoid && Math.hypot(q.x - x - 0.5, q.z - z - 0.5) < 9) { ok = false; break; }
    if (ok) return [x + 0.5, j + 1, z + 0.5];
  }
  const s = w.def.spawn; return [s.x, s.y, s.z];
}

function place(p, x, y, z, yaw) {
  Object.assign(p, { x, y, z, yaw, pitch: 0, vy: 0, kx: 0, kz: 0, lg: 0, lgx: 0, lgz: 0, gl: false, fw: [], ground: true, crouch: false, sprint: false,
    mv: false, hp: MAX_HP, alive: true, inv: now() + 1500, keys: 0, fallTop: y, fallDist: 0, bowT: 0, windAirUntil: 0, wbSafe: false, lastAttacker: 0 });
}

// ------------------------------------------------------------------------------------------ physics
function glideStep(w, p) {
  const f = DT / 0.05, t = now();
  const d = dirOf(p), pm = -rad(p.pitch);
  const lookH = Math.hypot(d[0], d[2]) || 1e-6, cosP = Math.cos(pm) * Math.cos(pm);
  let vx = p.gvx, vy = p.gvy, vz = p.gvz;
  const mh = Math.hypot(vx, vz);
  vy += 0.08 * (-1 + cosP * 0.75) * f;
  if (vy < 0) { const lift = vy * -0.1 * cosP * f; vy += lift; vx += d[0] / lookH * lift; vz += d[2] / lookH * lift; }
  if (pm < 0) { const lift = mh * -Math.sin(pm) * 0.04 * f; vy += lift * 3.2; vx -= d[0] / lookH * lift; vz -= d[2] / lookH * lift; }
  const al = 1 - Math.pow(0.9, f); vx += (d[0] / lookH * mh - vx) * al; vz += (d[2] / lookH * mh - vz) * al;
  p.fw = p.fw.filter((e) => e > t);
  for (let q = 0; q < p.fw.length; q++) {
    const b = 1 - Math.pow(0.5, f);
    vx += d[0] * 0.1 * f + (d[0] * 1.5 - vx) * b; vy += d[1] * 0.1 * f + (d[1] * 1.5 - vy) * b; vz += d[2] * 0.1 * f + (d[2] * 1.5 - vz) * b;
  }
  vx *= Math.pow(0.99, f); vy *= Math.pow(0.98, f); vz *= Math.pow(0.99, f);
  const spd0 = Math.hypot(vx, vz), S = 20 * DT;
  let hitH = false;
  if (vx) { const old = p.x; p.x += vx * S; if (w.collide(p.x, p.y, p.z)) { p.x = old; vx = 0; hitH = true; } }
  if (vz) { const old = p.z; p.z += vz * S; if (w.collide(p.x, p.y, p.z)) { p.z = old; vz = 0; hitH = true; } }
  if (hitH) {
    const dmg = Math.floor((spd0 - Math.hypot(vx, vz)) * 10 - 3);
    if (dmg > 0) hurtDirect(w, p, dmg);                       // kinetic energy damage (wall crash)
  }
  {
    const ns = 1 + Math.floor(Math.abs(vy * S) / 0.4);
    for (let q = 0; q < ns; q++) {
      const oy = p.y; p.y += vy * S / ns;
      if (w.collide(p.x, p.y, p.z)) {
        if (vy < 0) { p.ground = true; p.y = Math.floor(p.y) + 1; const sp = -vy * 20; if (sp > 14) hurtDirect(w, p, Math.floor((sp - 14) * 0.9)); } else p.y = oy;
        vy = 0; break;
      }
    }
  }
  p.gvx = vx; p.gvy = vy; p.gvz = vz; p.vy = vy * 20; p.mv = true; p.crouch = false; p.sprint = false;
  if (p.ground || !p.alive || !p.el) {
    const lost = !p.el && !p.ground && p.alive;
    p.gl = false; p.fw = []; p.fallTop = p.y; p.fallDist = 0;
    if (lost) { p.vy = Math.max(-I.TERMINAL, Math.min(0, vy * 20)); p.kx = vx * 20; p.kz = vz * 20; p.ground = false; } else p.vy = 0;
  } else { p.ground = false; p.fallTop = p.y; p.fallDist = 0; }
}

function step(w, p) {
  const web = w.inWeb(p);
  if (web) { p.gl = false; p.fw = []; p.lg = 0; p.kx *= 0.7; p.kz *= 0.7; }
  if (p.gl && p.alive) { glideStep(w, p); return; }
  const frozen = !p.alive, k = frozen ? 0 : p.keys;
  const s = Math.sin(rad(p.yaw)), c = Math.cos(rad(p.yaw));
  let fx = 0, fz = 0;
  if (k & 1) { fx -= s; fz -= c; } if (k & 4) { fx += s; fz += c; } if (k & 8) { fx += c; fz -= s; } if (k & 2) { fx -= c; fz += s; }
  const len = Math.hypot(fx, fz); if (len > 1) { fx /= len; fz /= len; }
  p.crouch = !frozen && !!(k & 32);
  p.sprint = !frozen && !p.crouch && !!(k & 64) && !!(k & 1);
  p.mv = len > 0;
  const mul = p.crouch ? 0.35 : (p.sprint ? 1.6 : 1);
  if (frozen) { p.kx = 0; p.kz = 0; }
  let lgs = 0;
  if (p.lg > 0 && !frozen) { lgs = Math.min(p.lg, 0.4, (8 + p.lg * 10) * DT); p.lg -= lgs; if (p.lg < 0.001) p.lg = 0; }
  const wk = web ? 0.15 : 1;
  const dx = ((fx * I.SPEED * mul + p.kx) * DT + p.lgx * lgs) * wk, dz = ((fz * I.SPEED * mul + p.kz) * DT + p.lgz * lgs) * wk;
  const kd = Math.pow(p.ground ? 0.012 : 0.12, DT); p.kx *= kd; p.kz *= kd;
  const ox = p.x, oz = p.z;
  if (dx) { const old = p.x; p.x += dx; if (w.collide(p.x, p.y, p.z)) p.x = old; else if (p.crouch && p.ground && !w.collide(p.x, p.y - 0.5, p.z)) p.x = old; }
  if (dz) { const old = p.z; p.z += dz; if (w.collide(p.x, p.y, p.z)) p.z = old; else if (p.crouch && p.ground && !w.collide(p.x, p.y - 0.5, p.z)) p.z = old; }
  p.x = Math.max(0.35, Math.min(w.W - 0.35, p.x)); p.z = Math.max(0.35, Math.min(w.D - 0.35, p.z));
  p.moved = Math.hypot(p.x - ox, p.z - oz);
  if ((k & 16) && p.ground) p.vy = I.JUMP;
  p.vy -= I.GRAVITY * DT; if (p.vy < 0) p.vy *= Math.exp(-0.404 * DT); if (p.vy < -I.TERMINAL) p.vy = -I.TERMINAL;
  let wh = web; if (web) { p.vy = Math.max(-1.2, Math.min(p.vy, 2)); p.fallTop = p.y; p.fallDist = 0; }
  p.ground = false;
  {
    const ns = 1 + Math.floor(Math.abs(p.vy * DT) / 0.4);
    for (let q = 0; q < ns; q++) {
      const oy = p.y; p.y += p.vy * DT / ns;
      if (!wh && w.webs.size && w.inWeb(p)) { wh = true; p.vy = Math.max(-1.2, Math.min(p.vy, 2)); p.fallTop = p.y; p.fallDist = 0; }   // landing in a cobweb cancels the fall
      if (w.collide(p.x, p.y, p.z)) { if (p.vy < 0) { p.ground = true; p.y = Math.floor(p.y) + 1; } else p.y = oy; p.vy = 0; }
    }
  }
  if (p.ground && p.alive) { const fd = (p.fallTop || p.y) - p.y; if (fd > 3.2 && !p.wbSafe) hurtDirect(w, p, Math.floor(fd - 3)); p.wbSafe = false; }
  if (p.ground) { p.fallTop = p.y; p.fallDist = 0; } else { if (p.y > p.fallTop) p.fallTop = p.y; p.fallDist = p.fallTop - p.y; }
}


// ------------------------------------------------------------------------------------------ inventory authority
// The client reports what it really carries ({t:'inv',tt:{itemId:count}}). The server never trusts valuable items blindly:
// a count may only go UP through a grant (kit, a confirmed loot claim, arrows that landed), it may always go down.
const VALUABLE = new Set([17, 18, 19, 50, 51, 52, 53, 54, 55, 57, 58, 59]);   // arrows are not budgeted: landed arrows are free pick-ups for (let a = 20; a <= 35; a++) VALUABLE.add(a);
function recompute(p) {
  const t = {};
  for (const k in p.raw) { let n = p.raw[k]; if (VALUABLE.has(+k)) n = Math.min(n, p.allow[k] || 0); if (n > 0) t[k] = n; }
  p.tally = t; const tm = now(); p.hist.push({ t: tm, tally: t });
  while (p.hist.length > 1 && tm - p.hist[0].t > 1500) p.hist.shift();
}
const has = (p, ty) => { if ((p.tally[ty] | 0) > 0) return true; for (const h of p.hist) if ((h.tally[ty] | 0) > 0) return true; return false; };
const histMax = (p, ty) => { let m = p.tally[ty] | 0; for (const h of p.hist) { const v = h.tally[ty] | 0; if (v > m) m = v; } return m; };
const heldOf = (p) => { const h = p.held | 0; return h > 0 && has(p, h) ? h : 0; };
function setInventory(p, inv) {
  p.raw = {}; p.allow = {}; p.hist = [];
  for (const e of inv) p.raw[e[1]] = (p.raw[e[1]] || 0) + e[2];
  for (const k in p.raw) if (VALUABLE.has(+k)) p.allow[k] = p.raw[k];
  recompute(p);
}
function onInv(p, tt) {
  const t = now(); if (t - p.invT < 40) return; p.invT = t;
  if (!tt || typeof tt !== 'object') return;
  const raw = {}; let n = 0;
  for (const k in tt) { const id = k | 0, c = tt[k] | 0; if (id < 1 || id > 160 || c < 1) continue; raw[id] = Math.min(2304 * 2, c); if (++n > 64) break; }
  if (t < p.totemLock) raw[51] = Math.min(raw[51] || 0, p.raw[51] || 0);
  for (const k in p.allow) { const have = raw[k] || 0; if (have < p.allow[k]) p.allow[k] = have; }       // anything that left the inventory can only come back via a grant
  p.raw = raw; recompute(p);
}
// ---- shared loot piles (death drops, thrown items, broken cobwebs)
function makePile(w, x, y, z, items, own) {
  if (!items.length) return;
  if (w.piles.size >= 400) { const [oid, op] = w.piles.entries().next().value; for (const ty in op.items) w.emitAll({ t: 'lootrm', id: oid, ty: +ty, n: op.items[ty], by: 0 }); w.piles.delete(oid); }
  const id = w.nextPile++, pile = { id, x, y, z, r: 4.5, items: {}, own };
  for (const [ty, n] of items) pile.items[ty] = (pile.items[ty] || 0) + n;
  w.piles.set(id, pile);
  w.emitAll({ t: 'loot', id, x: r2(x), y: r2(y), z: r2(z), r: pile.r, own, items: items.map((e) => [e[0], e[1]]) });
}
function cleanItems(p, list, cap, useHist) {
  const out = [], seen = {};
  if (!Array.isArray(list)) return out;
  for (const e of list.slice(0, 64)) {
    if (!Array.isArray(e)) continue; const ty = e[0] | 0; let n = e[1] | 0;
    if (ty < 1 || ty > 160 || n < 1 || seen[ty]) continue; seen[ty] = 1;
    const have = cap ? (cap[ty] | 0) : histMax(p, ty); n = Math.min(n, have, 2304); if (n > 0) out.push([ty, n]);
  }
  return out;
}
function onLoot(w, p, m) {
  if (m.kind === 'death') {
    if (p.alive || p.looted || !p.deathTally) return; p.looted = true;
    const items = cleanItems(p, m.items, p.deathTally); makePile(w, p.deathPos[0], p.deathPos[1] + 0.4, p.deathPos[2], items, 0);
  } else if (m.kind === 'throw') {
    if (!p.alive || now() - p.throwT < 60) return; p.throwT = now();
    const items = cleanItems(p, m.items, null); if (items.length) makePile(w, p.x, p.y + 1, p.z, items, p.id);
  }
}
function onClaim(w, p, m) {
  const pile = w.piles.get(m.id | 0), ty = m.ty | 0, n = m.n | 0;
  if (!pile || !p.alive || n < 1 || (pile.items[ty] | 0) < n || Math.hypot(p.x - pile.x, p.z - pile.z) > pile.r + 3 || Math.abs(p.y - pile.y) > 10) { send(p, { t: 'lootno', ty, n }); return; }
  pile.items[ty] -= n; if (pile.items[ty] <= 0) delete pile.items[ty];
  if (VALUABLE.has(ty)) { p.allow[ty] = (p.allow[ty] || 0) + n; recompute(p); }
  w.emitAll({ t: 'lootrm', id: pile.id, ty, n, by: p.id });
  if (!Object.keys(pile.items).length) w.piles.delete(pile.id);
}
// ---- cobwebs
function onWeb(w, p, m) {
  const mm = /^(-?\d+),(-?\d+),(-?\d+)$/.exec(String(m.c || '')); if (!mm || !p.alive) return;
  const i = +mm[1], j = +mm[2], k = +mm[3], key = i + ',' + j + ',' + k, t = now();
  if (!w.inB(i, j, k) || !reachOk(p, i, j, k)) return;
  if (m.op === 'add') {
    p.bq = p.bq.filter((x) => t - x < 1000); if (p.bq.length >= 14) return; p.bq.push(t);
    const ok = has(p, WEB_ID) && heldOf(p) === WEB_ID && !w.isSolid(i, j, k) && !w.webs.has(key) && w.webs.size < 3000 &&
      (w.isSolid(i + 1, j, k) || w.isSolid(i - 1, j, k) || w.isSolid(i, j + 1, k) || w.isSolid(i, j - 1, k) || w.isSolid(i, j, k + 1) || w.isSolid(i, j, k - 1));
    if (!ok) { send(p, { t: 'web', op: 'no', c: key }); return; }
    w.webs.add(key); w.emit({ t: 'web', op: 'add', c: key, by: p.id }, i, j, k, null); w.events[w.events.length - 1].all = true;
  } else if (m.op === 'hit') {
    if (!w.webs.has(key)) { send(p, { t: 'web', op: 'del', c: key, by: 0 }); return; }
    if (p.webKey !== key || t - p.webT > 500) { p.webKey = key; p.webProg = 0; p.webT = t - 50; }
    const dt = Math.min(0.2, (t - p.webT) / 1000); p.webT = t;
    p.webProg += dt / (heldOf(p) === 57 ? 0.4 : 4);                 // 4 s by hand, 0.4 s with a sword
    if (p.webProg >= 1) {
      w.webs.delete(key); p.webProg = 0; p.webKey = '';
      w.emitAll({ t: 'web', op: 'del', c: key, by: p.id }); makePile(w, i + 0.5, j + 0.3, k + 0.5, [[WEB_ID, 1]], 0);
    }
  }
}

// ------------------------------------------------------------------------------------------ combat
const eyeOf = (p) => [p.x, p.y + (p.crouch ? 1.27 : 1.62), p.z];
const dirOf = (p) => [-Math.sin(rad(p.yaw)) * Math.cos(rad(p.pitch)), Math.sin(rad(p.pitch)), -Math.cos(rad(p.yaw)) * Math.cos(rad(p.pitch))];

function rayAabb(o, d, mn, mx) {
  let t0 = 0, t1 = 1e9;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-9) { if (o[a] < mn[a] || o[a] > mx[a]) return -1; }
    else { let a0 = (mn[a] - o[a]) / d[a], a1 = (mx[a] - o[a]) / d[a]; if (a0 > a1) { const t = a0; a0 = a1; a1 = t; } if (a0 > t0) t0 = a0; if (a1 < t1) t1 = a1; if (t0 > t1) return -1; }
  }
  return t0;
}

function totemSave(w, p) {
  if (p.alive && p.hp <= 0 && has(p, 51)) {
    p.raw[51] = Math.max(0, (p.raw[51] || 0) - 1); p.allow[51] = Math.max(0, (p.allow[51] || 0) - 1); recompute(p); p.totemLock = now() + 800;
    p.hp = 2; p.inv = now() + 1200;
    send(p, { t: 'totem' });
    w.chat('\u200e' + p.name + ' popped a totem of undying');
  }
}
function hurtDirect(w, p, dmg) {
  if (!p.alive || dmg <= 0) return;
  p.hp = Math.max(0, Math.round((p.hp - dmg) * 10) / 10);
  totemSave(w, p);
  w.emit({ t: 'hit', v: p.id, a: 0, d: dmg, c: 0, hp: Math.ceil(p.hp), kx: 0, kz: 0, sm: 0 }, p.x, p.y, p.z, [p.id]);
  if (p.hp <= 0) kill(w, p, null);
}
function kill(w, v, a) {
  if (!v.alive) return;
  v.alive = false; v.hp = 0; v.gl = false; v.deaths++; v.deadAt = now(); v.looted = false; v.deathPos = [v.x, v.y, v.z];
  v.deathTally = {}; for (const k in v.tally) v.deathTally[k] = histMax(v, k); for (const h of v.hist) for (const k in h.tally) v.deathTally[k] = Math.max(v.deathTally[k] | 0, h.tally[k]);
  const killer = a && a !== v ? a : (v.lastAttacker && now() - v.lastAttackT < 12000 ? w.players.get(v.lastAttacker) : null);
  if (killer && killer !== v) { killer.kills++; w.chat('\u200e' + v.name + ' was killed by ' + killer.name); }
  else { w.chat('\u200e' + v.name + ' died'); }
}
function dealHit(w, a, v, dmg, crit, kxs, kzs, up, smash) {
  const ar = armorOf(v);
  if (ar) dmg = Math.max(0.5, Math.round(dmg * (1 - ar) * 10) / 10);
  v.hp = Math.max(0, Math.round((v.hp - dmg) * 10) / 10);
  if (a && a !== v) { v.lastAttacker = a.id; v.lastAttackT = now(); }
  totemSave(w, v);
  v.kx = kxs; v.kz = kzs; v.vy = up; v.ground = false;
  w.emit({ t: 'hit', v: v.id, a: a ? a.id : 0, d: dmg, c: (crit || smash) ? 1 : 0, hp: Math.ceil(v.hp), kx: r3(kxs), kz: r3(kzs), sm: smash || 0 }, v.x, v.y, v.z, a ? [a.id, v.id] : [v.id]);
  if (v.hp <= 0) kill(w, v, a);
}
function maceBurst(w, p) {
  p.windAirUntil = 0; p.vy = I.WMACE.V * 1.1; p.ground = false; p.wbSafe = true; p.fallTop = p.y; p.fallDist = 0; p.kx = 0; p.kz = 0;
  w.emit({ t: 'wb', x: r2(p.x), y: r2(p.y), z: r2(p.z) }, p.x, p.y, p.z);
}
function playerAttack(w, p) {
  if (!p.alive) return;
  const t0 = now(), h = heldOf(p);
  const wmace = h === I.WMACE.ID, mace = h === I.MACE.ID || wmace, spear = h === I.SPEAR.ID, sword = h === I.SWORD.ID;
  if (h === I.BOW.ID || h === 54 || h === 53) return;
  const ch = Math.min(1, (t0 - p.lastAtkT) / I.wcd(h));
  if (ch < 0.2) return; p.lastAtkT = t0;
  w.emit({ t: 'swing', id: p.id }, p.x, p.y, p.z);
  if (spear && ch > 0.6) { p.lgx = -Math.sin(rad(p.yaw)); p.lgz = -Math.cos(rad(p.yaw)); p.lg = I.SPEAR.LUNGE * ch; }
  const o = eyeOf(p), d = dirOf(p); let best = null, bd = 1e9;
  const reach = spear ? I.SPEAR.REACH : (mace ? I.MACE.REACH : I.REACH_HIT);
  for (const v of w.players.values()) {
    if (v === p || !v.alive || t0 < v.inv) continue;
    if (Math.abs(v.x - p.x) > 8 || Math.abs(v.z - p.z) > 8) continue;
    const dist = rayAabb(o, d, [v.x - 0.45, v.y - 0.1, v.z - 0.45], [v.x + 0.45, v.y + 1.95, v.z + 0.45]);
    if (dist < 0 || dist > reach || dist >= bd) continue;
    let blocked = false;
    for (let s = 0.2; s < dist; s += 0.15) if (w.isSolid(Math.floor(o[0] + d[0] * s), Math.floor(o[1] + d[1] * s), Math.floor(o[2] + d[2] * s))) { blocked = true; break; }
    if (!blocked) { best = v; bd = dist; }
  }
  if (!best) return;
  const v = best, crit = !p.ground && p.vy < -0.5 && ch > 0.85;
  let dmg = sword ? (crit ? 5.5 : I.SWORD.DMG) : (crit ? 3 : 2), smash = 0, str = 9 + (p.sprint ? 4 : 0) + (crit ? 3 : 0), up = crit ? 7.5 : 6;
  if (mace) {
    const fall0 = Math.max(0, p.fallDist || 0); dmg = I.MACE.BASE;
    const windAir = wmace && !p.ground && t0 < p.windAirUntil;
    const fall = windAir ? Math.max(fall0, 3) : fall0;
    if (!p.ground && ((p.vy < 0 && fall >= (wmace ? 2 : I.MACE.MIN_FALL)) || windAir)) {
      smash = r3(fall); dmg += I.maceBonus(fall); str = I.MACE.KB_H + Math.min(fall, 8) * 0.5; up = I.MACE.KB_UP + Math.min(fall, 10) * 0.3; p.fallTop = p.y; p.fallDist = 0;
    } else { str = 9; up = 6; }
  } else if (spear) {
    dmg = I.SPEAR.BASE + (p.sprint ? 1.5 : 0) + (crit ? 1.5 : 0); str = I.SPEAR.KB + (p.sprint ? 3 : 0); up = 6.5; p.lg += I.SPEAR.HIT_EXTRA;
  }
  if (wmace && smash) { dmg += I.WMACE.BONUS; str = Math.max(str, 8); up = Math.max(up, I.WMACE.UP); }
  dmg *= 0.2 + 0.8 * ch * ch; dmg = Math.round(dmg * 10) / 10;
  v.inv = t0 + (smash ? 300 : 500);
  dealHit(w, p, v, dmg, crit, -Math.sin(rad(p.yaw)) * str, -Math.cos(rad(p.yaw)) * str, up, smash);
  if (smash) w.chat('\u200e' + p.name + ' smashed ' + v.name + ' from ' + smash.toFixed(1) + ' blocks (' + dmg + ' dmg)');
  if (wmace && smash && p.alive) maceBurst(w, p);
}

// ---- wind charge / pearls / arrows
function fireWind(w, p, d) {
  const e = eyeOf(p);
  const c = { id: w.nextCharge++, owner: p.id, x: e[0] + d[0] * 0.5, y: e[1] - 0.1 + d[1] * 0.5, z: e[2] + d[2] * 0.5, dx: d[0], dy: d[1], dz: d[2], age: 0 };
  w.emit({ t: 'wc', id: c.id, o: p.id, x: r3(c.x), y: r3(c.y), z: r3(c.z), dx: r3(d[0]), dy: r3(d[1]), dz: r3(d[2]), sp: I.WIND.SPEED }, c.x, c.y, c.z);
  w.emit({ t: 'swing', id: p.id }, p.x, p.y, p.z);
  if (w.isSolid(Math.floor(c.x), Math.floor(c.y), Math.floor(c.z))) { windBurst(w, c, e[0], e[1], e[2], -d[0], -d[1], -d[2], null); return; }
  w.charges.push(c);
}
function spawnWind(w, p) {
  if (!p.alive || heldOf(p) !== I.WIND.ID) return;
  const t0 = now(); if (t0 - p.lastWind < I.WIND.CD - 30) return; p.lastWind = t0;
  fireWind(w, p, dirOf(p));
}
function windBurst(w, c, x, y, z, nx, ny, nz, direct) {
  const WI = I.WIND;
  for (const e of w.pearls) {
    let ex = e.x - x, ey = e.y - y, ez = e.z - z; const dist = Math.hypot(ex, ey, ez);
    if (dist <= 2.6) { e.brk = true; continue; }
    if (dist > WI.R + 0.5) continue;
    if (dist < 0.05) { ex = 0; ey = 1; ez = 0; } else { ex /= dist; ey /= dist; ez /= dist; }
    ex += nx * 0.5; ey += ny * 0.5; ez += nz * 0.5; const l2 = Math.hypot(ex, ey, ez) || 1; ex /= l2; ey /= l2; ez /= l2;
    const f2 = 1 - Math.min(dist, WI.R) / WI.R, sp2 = WI.KB * (0.35 + 0.65 * f2) * 1.1;
    e.vx = ex * sp2 + e.vx * 0.25; e.vy = ey * sp2 + e.vy * 0.25; e.vz = ez * sp2 + e.vz * 0.25;
  }
  w.emit({ t: 'wcx', id: c.id, x: r3(x), y: r3(y), z: r3(z), nx: r3(nx), ny: r3(ny), nz: r3(nz) }, x, y, z);
  for (const q of w.players.values()) {
    if (!q.alive) continue;
    let ex = q.x - x, ey = (q.y + 0.9) - y, ez = q.z - z; const dist = Math.hypot(ex, ey, ez);
    if (dist > WI.R) continue;
    if (dist < 0.05) { ex = 0; ey = 1; ez = 0; } else { ex /= dist; ey /= dist; ez /= dist; }
    ex += nx * 0.5; ey += ny * 0.5; ez += nz * 0.5; ey = Math.max(ey, 0.4);
    const l = Math.hypot(ex, ey, ez) || 1; ex /= l; ey /= l; ez /= l;
    const f = 1 - Math.min(dist, WI.R) / WI.R, sp = WI.KB * (0.35 + 0.65 * f);
    q.kx = ex * sp; q.kz = ez * sp; q.vy = ey * sp * 1.1; q.ground = false;
    if (q.id === c.owner) q.windAirUntil = now() + 4500;            // self-boost -> wind mace can hit any time in the air
    else { q.lastAttacker = c.owner; q.lastAttackT = now(); }
  }
  const owner = w.players.get(c.owner) || null;
  if (direct && direct.alive && direct.id !== c.owner) dealHit(w, owner, direct, WI.DIRECT, false, direct.kx, direct.kz, direct.vy, 0);
  for (let n = w.pearls.length - 1; n >= 0; n--) { const e = w.pearls[n]; if (e.brk) { pearlLand(w, e, e.x, Math.min(e.y, w.H - 3.5), e.z); w.pearls.splice(n, 1); } }
}
function safeSpot(w, x, y, z) {
  const ok = (a, b, c) => b >= 0 && b < w.H - 2 && a > 0.4 && a < w.W - 0.4 && c > 0.4 && c < w.D - 0.4 && !w.collide(a, b, c);
  for (const r of [0, 0.3, 0.6, 0.9, 1.2, 1.5]) {
    const na = r ? 12 : 1;
    for (let a = 0; a < na; a++) {
      const ang = (a / na) * 6.2832, cx = x + Math.cos(ang) * r, cz = z + Math.sin(ang) * r;
      for (const dy of [0, 0.2, 0.5, 0.8, 1.1, 1.5, 2, -0.3, -0.7, -1.2]) { const cy = y + dy; if (ok(cx, cy, cz)) return [cx, cy, cz]; }
    }
  }
  return null;
}
function pearlLand(w, e, x, y, z) {
  const p = w.players.get(e.owner); if (!p || !p.alive) return;
  const sp = safeSpot(w, x, y, z); if (!sp) return;
  const a = [p.x, p.y, p.z];
  p.x = sp[0]; p.y = sp[1]; p.z = sp[2]; p.vy = 0; p.kx = 0; p.kz = 0; p.ground = false; p.fallTop = p.y; p.fallDist = 0; p.gl = false;
  w.emit({ t: 'tp', a: [r2(a[0]), r2(a[1]), r2(a[2])], b: [r2(sp[0]), r2(sp[1]), r2(sp[2])] }, sp[0], sp[1], sp[2]);
  hurtDirect(w, p, 3);
}
function throwPearl(w, p) {
  if (!p.alive || heldOf(p) !== 19) return;
  const t0 = now(); if (t0 - p.lastPearl < 230) return; p.lastPearl = t0;
  w.emit({ t: 'swing', id: p.id }, p.x, p.y, p.z);
  const e = eyeOf(p), d = dirOf(p), PE = I.PEARL;
  let sx = e[0] + d[0] * 0.5, sy = e[1] - 0.1 + d[1] * 0.5, sz = e[2] + d[2] * 0.5;
  if (w.isSolid(Math.floor(sx), Math.floor(sy), Math.floor(sz))) { sx = e[0]; sy = e[1]; sz = e[2]; }
  w.pearls.push({ owner: p.id, x: sx, y: sy, z: sz, vx: d[0] * PE.SPEED, vy: d[1] * PE.SPEED + 1.2, vz: d[2] * PE.SPEED, age: 0 });
}
function stepPearls(w) {
  const PE = I.PEARL;
  for (let n = w.pearls.length - 1; n >= 0; n--) {
    const e = w.pearls[n]; e.age += DT; e.vy -= PE.GRAV * DT;
    const total = Math.hypot(e.vx, e.vy, e.vz) * DT, steps = Math.max(1, Math.ceil(total / 0.12)), sl = DT / steps;
    let done = false;
    for (let s = 0; s < steps && !done; s++) {
      const nx = e.x + e.vx * sl, ny = e.y + e.vy * sl, nz = e.z + e.vz * sl;
      let hit = w.isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz));
      if (!hit) for (const q of w.players.values()) if (q.alive && q.id !== e.owner && Math.abs(nx - q.x) < 0.5 && Math.abs(nz - q.z) < 0.5 && ny > q.y - 0.1 && ny < q.y + 1.95) { hit = true; break; }
      if (hit) { pearlLand(w, e, e.x, e.y, e.z); done = true; } else { e.x = nx; e.y = ny; e.z = nz; }
    }
    if (!done && (e.y < -10 || e.age > PE.LIFE || e.x < -4 || e.x > w.W + 4 || e.z < -4 || e.z > w.D + 4)) done = true;
    if (done) w.pearls.splice(n, 1);
  }
}
function stepCharges(w) {
  if (!w.charges.length) return;
  const WI = I.WIND;
  for (let n = w.charges.length - 1; n >= 0; n--) {
    const c = w.charges[n]; c.age += DT; let done = false;
    for (const pr of w.pearls) if (Math.hypot(c.x - pr.x, c.y - pr.y, c.z - pr.z) < 0.75) { windBurst(w, c, c.x, c.y, c.z, -c.dx, -c.dy, -c.dz, null); done = true; break; }
    const total = WI.SPEED * DT, steps = Math.ceil(total / 0.12), sl2 = total / steps;
    for (let s = 0; s < steps && !done; s++) {
      const px = c.x, py = c.y, pz = c.z; c.x += c.dx * sl2; c.y += c.dy * sl2; c.z += c.dz * sl2;
      for (const pr of w.pearls) if (Math.hypot(c.x - pr.x, c.y - pr.y, c.z - pr.z) < 1.3) { windBurst(w, c, c.x, c.y, c.z, -c.dx, -c.dy, -c.dz, null); done = true; break; }
      if (done) break;
      for (const q of w.players.values()) {
        if (!q.alive || (q.id === c.owner && c.age < 0.25)) continue;
        if (c.x > q.x - 0.5 && c.x < q.x + 0.5 && c.z > q.z - 0.5 && c.z < q.z + 0.5 && c.y > q.y - 0.15 && c.y < q.y + 2.0) { windBurst(w, c, c.x, c.y, c.z, -c.dx, -c.dy, -c.dz, q); done = true; break; }
      }
      if (done) break;
      const ci = Math.floor(c.x), cj = Math.floor(c.y), ck = Math.floor(c.z);
      if (w.isSolid(ci, cj, ck) || c.y < -5) {
        let nx = 0, ny = 0, nz = 0;
        if (Math.floor(px) !== ci) nx = -Math.sign(c.dx); if (Math.floor(py) !== cj) ny = -Math.sign(c.dy); if (Math.floor(pz) !== ck) nz = -Math.sign(c.dz);
        if (!nx && !ny && !nz) { nx = -c.dx; ny = -c.dy; nz = -c.dz; }
        const l = Math.hypot(nx, ny, nz) || 1; windBurst(w, c, px, py, pz, nx / l, ny / l, nz / l, null); done = true;
      }
    }
    if (!done && c.age > WI.LIFE) { windBurst(w, c, c.x, c.y, c.z, 0, 1, 0, null); done = true; }
    if (done) w.charges.splice(n, 1);
  }
}
function playerShoot(w, p) {
  if (!p.alive || !p.bowT || heldOf(p) !== I.BOW.ID || !has(p, 56)) { p.bowT = 0; return; }
  const B = I.BOW, c = Math.min(1, (now() - p.bowT) / 1000); p.bowT = 0; if (c < 0.15) return;
  const e = eyeOf(p), d = dirOf(p), speed = B.VMIN + (B.VMAX - B.VMIN) * c;
  w.emit({ t: 'swing', id: p.id }, p.x, p.y, p.z);
  w.arrows.push({ id: w.nextArrow++, own: p.id, x: e[0] + d[0] * 0.6, y: e[1] - 0.1 + d[1] * 0.6, z: e[2] + d[2] * 0.6, vx: d[0] * speed, vy: d[1] * speed, vz: d[2] * speed, dmg: (2 + 4.5 * c) * (c >= 1 ? 1.15 : 1), full: c >= 1, age: 0 });
}
function stepArrows(w) {
  const B = I.BOW;
  for (let i = w.arrows.length - 1; i >= 0; i--) {
    const a = w.arrows[i]; a.age += DT;
    a.vy -= B.GRAV * DT; const dr = Math.pow(0.99, DT / 0.05); a.vx *= dr; a.vy *= dr; a.vz *= dr;
    const sp = Math.hypot(a.vx, a.vy, a.vz), n = Math.max(1, Math.ceil(sp * DT / 0.3));
    let dead = false;
    for (let s = 0; s < n && !dead; s++) {
      const nx = a.x + a.vx * DT / n, ny = a.y + a.vy * DT / n, nz = a.z + a.vz * DT / n;
      if (w.isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz))) { w.emit({ t: 'arland', x: r2(a.x), y: r2(a.y), z: r2(a.z) }, a.x, a.y, a.z); dead = true; break; }
      a.x = nx; a.y = ny; a.z = nz;
      for (const v of w.players.values()) {
        if (!v.alive || v.id === a.own || now() < v.inv) continue;
        if (Math.abs(a.x - v.x) < 0.5 && Math.abs(a.z - v.z) < 0.5 && a.y > v.y - 0.1 && a.y < v.y + 1.95) {
          const owner = w.players.get(a.own) || null, k = 0.07;
          v.inv = now() + 350;
          dealHit(w, owner, v, Math.round(a.dmg * 10) / 10, a.full, a.vx * k, a.vz * k, 3.5, 0);
          dead = true; break;
        }
      }
    }
    if (dead || a.age > 8 || a.y < -20) w.arrows.splice(i, 1);
  }
}

// ---- blocks
const reachOk = (p, i, j, k) => { const e = eyeOf(p); return Math.hypot(e[0] - (i + 0.5), e[1] - (j + 0.5), e[2] - (k + 0.5)) <= I.REACH_BLOCK; };
function canBlock(p) { if (!p.alive) return false; const t = now(); p.bq = p.bq.filter((x) => t - x < 1000); if (p.bq.length >= 14) return false; p.bq.push(t); return true; }
function setBlock(w, i, j, k, ty) {                              // ty -1 removes
  const ix = w.idx(i, j, k);
  w.grid[ix] = ty < 0 ? 0 : (((ty + 1) & 127) | 128);
  const orig = w.base[ix];
  if (w.grid[ix] === orig) w.diff.delete(ix); else w.diff.set(ix, ty);
  w.emit({ t: 'blk', i, j, k, ty }, i, j, k);
}
function breakBlock(w, p, i, j, k) {
  if (!canBlock(p) || !w.inB(i, j, k) || !w.isSolid(i, j, k) || !reachOk(p, i, j, k) || j <= 0) return w.resync(i, j, k, p);
  setBlock(w, i, j, k, -1);
}
function placeBlock(w, p, i, j, k, ty) {
  ty |= 0;
  if (!canBlock(p) || !w.inB(i, j, k) || ty < 0 || ty > 63 || w.grid[w.idx(i, j, k)] !== 0 || !reachOk(p, i, j, k)) return w.resync(i, j, k, p);
  const nb = w.isSolid(i + 1, j, k) || w.isSolid(i - 1, j, k) || w.isSolid(i, j + 1, k) || w.isSolid(i, j - 1, k) || w.isSolid(i, j, k + 1) || w.isSolid(i, j, k - 1);
  if (!nb) return w.resync(i, j, k, p);
  for (const q of w.players.values()) if (q.alive && q.x + 0.3 > i && q.x - 0.3 < i + 1 && q.z + 0.3 > k && q.z - 0.3 < k + 1 && q.y + 1.8 > j && q.y < j + 1) return w.resync(i, j, k, p);
  setBlock(w, i, j, k, ty);
}

// ------------------------------------------------------------------------------------------ kits / join
function sendKit(p) {
  const kit = KITS[p.kitId] || KITS[DEFAULT_KIT];
  p.eq = kit.armor.slice(); setInventory(p, kit.inv);
  send(p, { t: 'kit', id: kit.id, name: kit.name, inv: kit.inv, hsel: 1 });
}
function menuMessage() {
  return {
    t: 'kits', def: DEFAULT_KIT, defMap: DEFAULT_MAP,
    kits: KIT_LIST.map((k) => ({ id: k.id, name: k.name, desc: k.desc, icon: k.icon, items: k.summary })),
    maps: Object.values(worlds).map((w) => ({ id: w.name, name: w.title, players: w.players.size })),
    online: allPlayers.size,
  };
}
function cleanName(s) {
  s = String(s || '').replace(/[\u0000-\u001f\u007f<>~]/g, '').trim().slice(0, 16);
  return s || 'Player';
}
function joinPlayer(p, m) {
  const mapId = worlds[m.map] ? m.map : DEFAULT_MAP, w = worlds[mapId];
  if (MAX_PLAYERS && allPlayers.size > MAX_PLAYERS) { send(p, { t: 'full' }); try { p.ws.close(1013, 'server full'); } catch (e) { /* */ } return; }
  p.name = cleanName(m.name); p.kitId = KITS[m.kit] ? m.kit : DEFAULT_KIT; p.world = w; p.joined = true;
  const sp = randSpawn(w, null); place(p, sp[0], sp[1], sp[2], Math.random() * 360);
  w.players.set(p.id, p);
  send(p, { t: 'map', name: w.name });
  sendKit(p);
  const b = []; for (const [ix, ty] of w.diff) { const j = ix % w.H, r = (ix - j) / w.H, i = r % w.W, k = (r - i) / w.W; b.push([i, j, k, ty]); }
  send(p, { t: 'hello', id: p.id, b });
  const ps = []; for (const q of w.players.values()) ps.push({ id: q.id, n: q.name, c: q.color });
  send(p, { t: 'pl', ps });
  send(p, { t: 'st', ph: 2, cd: 0, ro: 1, win: 0, wn: '' });
  if (w.webs.size) send(p, { t: 'webs', b: [...w.webs] });
  for (const pl of w.piles.values()) send(p, { t: 'loot', id: pl.id, x: r2(pl.x), y: r2(pl.y), z: r2(pl.z), r: pl.r, own: 0, items: Object.keys(pl.items).map((k) => [+k, pl.items[k]]) });
  for (const q of w.players.values()) if (q !== p && (q.eq[0] || q.eq[1] || q.eq[2] || q.eq[3])) send(p, { t: 'chat', m: '~E' + q.id + ',' + q.eq.join('') });
  send(p, { t: 'chat', m: '\u200eWelcome ' + p.name + '! Map: ' + w.title + ' | kit: ' + KITS[p.kitId].name + ' | players: ' + w.players.size });
  send(p, { t: 'chat', m: '\u200eCommands: !kit <id>  !kits  !top  !players' });
  w.emitAll({ t: 'pl', add: 1, ps: [{ id: p.id, n: p.name, c: p.color }] });
  w.chat('\u200e' + p.name + ' joined');
  log('join', p.id, p.name, w.name, p.kitId, 'online', allPlayers.size);
}
function leavePlayer(p) {
  allPlayers.delete(p);
  const w = p.world; if (!w || !w.players.has(p.id)) return;
  w.players.delete(p.id);
  for (const q of w.pearls.filter((e) => e.owner === p.id)) w.pearls.splice(w.pearls.indexOf(q), 1);
  w.emitAll({ t: 'pl', add: 1, ps: [], del: [p.id] });
  w.chat('\u200e' + p.name + ' left');
  log('leave', p.id, p.name, 'online', allPlayers.size);
}

function handleChat(w, p, raw) {
  const s = String(raw || '');
  let mm;
  if ((mm = /^~E(\d+),([0-5]{4})$/.exec(s))) {              // equipment broadcast
    if (+mm[1] !== p.id) return;
    const e = mm[2].split('').map(Number).map((v) => Math.min(4, v));
    p.eq = e; w.emitAll({ t: 'chat', m: '~E' + p.id + ',' + e.join('') }); return;
  }
  const txt = s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
  if (!txt) return;
  const t = now(); if (t - p.chatT < 400) return; p.chatT = t;
  if (txt[0] === '!') return command(w, p, txt);
  w.chat('<' + p.name + '\u200e> \u200e' + txt);
}
function command(w, p, txt) {
  const [c, a] = txt.slice(1).split(/\s+/);
  if (c === 'kits') { w.chatTo(p, '\u200eKits: ' + KIT_LIST.map((k) => k.id).join(', ')); }
  else if (c === 'kit') { if (KITS[a]) { p.kitId = a; w.chatTo(p, '\u200eKit "' + KITS[a].name + '" will be given when you respawn'); } else w.chatTo(p, '\u200eUnknown kit'); }
  else if (c === 'top') { const top = [...w.players.values()].sort((x, y) => y.kills - x.kills).slice(0, 5); w.chatTo(p, '\u200eTop: ' + top.map((q, i) => (i + 1) + '.' + q.name + ' ' + q.kills + 'K/' + q.deaths + 'D').join('  ')); }
  else if (c === 'tp' && process.env.ALLOW_DEBUG === '1') { const q = w.players.get(+a); if (q) { for (const [ox, oz, yw] of [[0, 2, 0], [0, -2, 180], [2, 0, 270], [-2, 0, 90]]) { if (w.isSolid(Math.floor(q.x + ox), Math.floor(q.y - 1), Math.floor(q.z + oz)) && !w.collide(q.x + ox, q.y, q.z + oz)) { p.x = q.x + ox; p.y = q.y; p.z = q.z + oz; p.yaw = yw; p.pitch = 0; p.inv = 0; p.dbg = 1; break; } } } }
  else if (c === 'y' && process.env.ALLOW_DEBUG === '1') { p.y += +a || 10; p.vy = 0; p.ground = false; p.fallTop = p.y; }
  else if (c === 'web' && process.env.ALLOW_DEBUG === '1') { const k = Math.floor(p.x) + ',' + Math.floor(p.y) + ',' + Math.floor(p.z); w.webs.add(k); w.emitAll({ t: 'web', op: 'add', c: k, by: 0 }); }
  else if (c === 'players') w.chatTo(p, '\u200eOnline: ' + w.players.size + ' on this map, ' + allPlayers.size + ' total');
}

function onMessage(p, txt) {
  let m; try { m = JSON.parse(txt); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  const t = now();
  p.msgBudget = Math.min(400, p.msgBudget + (t - p.msgT) * 0.3) - 1; p.msgT = t;       // ~300 msgs/s sustained
  if (p.msgBudget < -50) return;
  if (!p.joined) { if (m.t === 'join') joinPlayer(p, m); else if (m.t === 'menu') send(p, menuMessage()); return; }
  const w = p.world;
  switch (m.t) {
    case 'in':
      p.keys = (m.k | 0) & 127;
      if (Number.isFinite(m.yaw)) p.yaw = m.yaw % 360;
      if (Number.isFinite(m.pitch)) p.pitch = Math.max(-89, Math.min(89, m.pitch));
      if (m.h !== undefined) { const h = m.h | 0; if (h !== p.held) p.lastAtkT = t; p.held = h; }
      p.el = m.e && has(p, 53) ? 1 : 0; p.lastInT = t; break;
    case 'inv': onInv(p, m.tt); break;
    case 'loot': onLoot(w, p, m); break;
    case 'claim': onClaim(w, p, m); break;
    case 'web': onWeb(w, p, m); break;
    case 'bd': if (p.alive && heldOf(p) === I.BOW.ID && has(p, 56)) p.bowT = t; break;
    case 'bc': p.bowT = 0; break;
    case 'bs': playerShoot(w, p); break;
    case 'glide': if (p.alive && p.el && has(p, 53) && !p.ground && !p.gl) { const d0 = dirOf(p); p.gl = true; p.fw = []; p.gvx = d0[0] * 0.14; p.gvz = d0[2] * 0.14; p.gvy = p.vy / 20; } break;
    case 'fw': if (p.alive && p.gl && has(p, 54) && t - p.lastFw > 250 && p.fw.length < 8) { p.lastFw = t; p.fw.push(t + 1250); } break;
    case 'respawn':
      if (!p.alive) {
        if (KITS[m.kit]) p.kitId = m.kit;
        const sp = randSpawn(w, p); place(p, sp[0], sp[1], sp[2], Math.random() * 360); sendKit(p);
      } break;
    case 'atk': if (m.h !== undefined) p.held = m.h | 0; playerAttack(w, p); break;
    case 'heal': {
      if (!p.alive) break;
      p.healTokens = Math.min(6, p.healTokens + (t - p.healT) / 1000 * 3); p.healT = t;
      const n = Math.min(Math.max(0, Number(m.n) || 0), 2, p.healTokens);
      if (n > 0) { p.healTokens -= n; p.hp = Math.min(MAX_HP, p.hp + n); }
      break;
    }
    case 'wind': if (m.h !== undefined) p.held = m.h | 0; spawnWind(w, p); break;
    case 'pearl': if (m.h !== undefined) p.held = m.h | 0; throwPearl(w, p); break;
    case 'brk': breakBlock(w, p, m.i | 0, m.j | 0, m.k | 0); break;
    case 'plc': placeBlock(w, p, m.i | 0, m.j | 0, m.k | 0, m.ty); break;
    case 'chat': handleChat(w, p, m.m); break;
    case 'ping': send(p, { t: 'pong', c: m.c }); break;
  }
}

// ------------------------------------------------------------------------------------------ tick
function resetWorld(w) { w.grid = new Uint8Array(w.base); w.diff.clear(); w.webs.clear(); w.piles.clear(); w.charges = []; w.pearls = []; w.arrows = []; log('world reset', w.name); }
function tickWorld(w) {
  w.tickN++;
  const list = [...w.players.values()];
  if (!list.length) { if (!w.idleT) w.idleT = now(); else if (now() - w.idleT > 120000 && (w.diff.size || w.webs.size || w.piles.size)) resetWorld(w); return; }
  w.idleT = 0;
  const tn = now();
  for (const p of list) {
    if (p.keys && tn - p.lastInT > 2500) p.keys = 0;            // client heartbeat is 200 ms: no input for 2.5 s = let go of the keys
    step(w, p);
    if (p.y < -15) { p.y = -15; p.vy = 0; if (p.alive) { p.hp = 0; w.emit({ t: 'hit', v: p.id, a: 0, d: 20, c: 0, hp: 0, kx: 0, kz: 0, sm: 0 }, p.x, p.y, p.z, [p.id]); kill(w, p, null); } }
  }
  stepCharges(w); stepPearls(w); stepArrows(w);
  broadcast(w, list);
}

function broadcast(w, list) {
  const t = now();
  // events go out every tick (0.02 s); full snapshots every SNAP_EVERY ticks (0.04 s), half of the players on odd ticks, half on even ticks
  // -> constant CPU / bandwidth per tick, no bursts, no stutter
  let anySnap = false;
  for (const p of list) { p.snapNow = ((w.tickN + (p.id & 1)) % SNAP_EVERY) === 0; if (p.snapNow) anySnap = true; }
  const evs = w.events; w.events = [];
  if (!anySnap && !evs.length) return;
  const ent = new Map(); const alive = [];
  if (anySnap) {
    for (const q of list) {
      if (!q.alive) continue;
      const bd = q.bowT ? Math.round(Math.max(0, Math.min(1, (t - q.bowT) / 1000)) * 100) : 0, hv = heldOf(q);
      const off = (q.tally[51] > 0 && hv !== 51) ? 51 : 0;               // totem in the off-hand is visible to everybody
      ent.set(q.id, JSON.stringify([q.id, r2(q.x), r2(q.y), r2(q.z), r1(q.yaw), r1(q.pitch), q.crouch ? 1 : 0, q.sprint ? 1 : 0, q.mv ? 1 : 0, q.ground ? 1 : 0, Math.ceil(q.hp), hv, (q.el ? 1 : 0) | (q.gl ? 2 : 0), off, bd]));
      alive.push(q);
    }
  }
  const CELL = 32, gw = Math.ceil(w.W / CELL) + 1, cells = new Map();
  for (const q of alive) { const key = Math.floor(q.z / CELL) * gw + Math.floor(q.x / CELL); let a = cells.get(key); if (!a) cells.set(key, a = []); a.push(q); }
  let pe = null, ar = null;
  if (anySnap) {
    pe = w.pearls.length || w.peLast ? JSON.stringify({ t: 'pe', ps: w.pearls.map((e) => [r2(e.x), r2(e.y), r2(e.z)]) }) : null; w.peLast = w.pearls.length;
    ar = w.arrows.length || w.arLast ? JSON.stringify({ t: 'ar', ps: w.arrows.map((a) => [r2(a.x), r2(a.y), r2(a.z), r2(a.vx), r2(a.vy), r2(a.vz)]) }) : null; w.arLast = w.arrows.length;
  }
  for (const p of list) {
    const parts = [];
    for (const e of evs) {
      if (e.all || (!e.ids && Math.abs(e.x - p.x) < NEAR_EVENT && Math.abs(e.z - p.z) < NEAR_EVENT) || (e.ids && (e.ids.includes(p.id) || (Math.abs(e.x - p.x) < NEAR_EVENT && Math.abs(e.z - p.z) < NEAR_EVENT)))) parts.push(e.s);
    }
    if (p.snapNow) {
      if (pe) parts.push(pe); if (ar) parts.push(ar);
      const near = [], cx = Math.floor(p.x / CELL), cz = Math.floor(p.z / CELL);
      for (const R of [1, 3, 8, 1000]) {
        near.length = 0;
        const z0 = Math.max(0, cz - R), z1 = Math.min(Math.ceil(w.D / CELL), cz + R), x0 = Math.max(0, cx - R), x1 = Math.min(gw - 1, cx + R);
        for (let zz = z0; zz <= z1; zz++) for (let xx = x0; xx <= x1; xx++) { const a = cells.get(zz * gw + xx); if (a) for (const q of a) if (q !== p) near.push(q); }
        if (near.length >= NS || R === 1000) break;
      }
      if (near.length > NS) { near.sort((a, b) => ((a.x - p.x) ** 2 + (a.z - p.z) ** 2 + (a.y - p.y) ** 2) - ((b.x - p.x) ** 2 + (b.z - p.z) ** 2 + (b.y - p.y) ** 2)); near.length = NS; }
      const psj = near.map((q) => ent.get(q.id)).join(',');
      const cd = Math.min(1, (t - p.lastAtkT) / I.wcd(heldOf(p)));
      parts.push('{"t":"s","ph":2,"cd":0,"ro":1,"me":[' + [r2(p.x), r2(p.y), r2(p.z), r2(p.vy), p.ground ? 1 : 0, p.crouch ? 1 : 0, p.sprint ? 1 : 0, p.mv ? 1 : 0, Math.ceil(p.hp), p.gl ? 1 : 0, p.fw.filter((e) => e > t).length, r2(cd)].join(',') + '],"ps":[' + psj + ']}');
    }
    if (parts.length) rawSend(p, parts.length === 1 ? parts[0] : '{"t":"batch","m":[' + parts.join(',') + ']}');
  }
}

let acc = 0, last = now(), tickTotal = 0, tickMax = 0;
setInterval(() => {
  const t = now(); acc += Math.min(200, t - last); last = t;
  let n = 0;
  while (acc >= DT * 1000 && n < 4) {
    acc -= DT * 1000; n++;
    const t0 = now();
    for (const w of Object.values(worlds)) { try { tickWorld(w); } catch (e) { console.error('tick error', e); } }
    const used = now() - t0; tickTotal += used; if (used > tickMax) tickMax = used;
  }
}, 4);

// ------------------------------------------------------------------------------------------ network
function log(...a) { if (process.env.QUIET !== '1') console.log(new Date().toISOString(), ...a); }
const statusJson = () => JSON.stringify({ ok: true, online: allPlayers.size, tickHz: 50, maps: Object.values(worlds).map((w) => ({ map: w.name, players: w.players.size })), tickAvgMs: r2(tickTotal / Math.max(1, Object.values(worlds)[0].tickN)), tickMaxMs: r2(tickMax) });
const handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(statusJson()); };
let server;
if (process.env.SSL_KEY && process.env.SSL_CERT) server = https.createServer({ key: fs.readFileSync(process.env.SSL_KEY), cert: fs.readFileSync(process.env.SSL_CERT) }, handler);
else server = http.createServer(handler);
const wss = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 2048 });
wss.on('connection', (ws, req) => {
  try { ws._socket.setNoDelay(true); } catch (e) { /* */ }
  const p = newPlayer(ws); allPlayers.add(p); ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => { try { onMessage(p, data.toString()); } catch (e) { console.error('msg error', e); } });
  ws.on('close', () => leavePlayer(p));
  ws.on('error', () => { /* */ });
  send(p, menuMessage());                                    // kit/map selection comes BEFORE entering the game
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { /* */ } } }, 20000);
server.listen(PORT, '0.0.0.0', () => log('PvP server listening on', PORT, 'maps:', Object.keys(worlds).join(','), process.env.SSL_KEY ? '(TLS)' : '(plain; put wss:// proxy in front)'));
process.on('uncaughtException', (e) => console.error('uncaught', e));
