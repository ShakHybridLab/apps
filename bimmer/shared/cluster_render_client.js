// SPDX-License-Identifier: MPL-2.0
// Copyright (C) 2026 Robert Nisipeanu
/**
 * Node 8 client for the cluster render service (../PROTOCOL.md): an app's
 * layers on the instrument cluster and the HUD. Copy this file into an app's
 * src/ and bundle it like any other module; it needs only the `net` and
 * `events` builtins.
 *
 *   const { ClusterRender } = require('./cluster_render_client.js');
 *   const cr = new ClusterRender('robertn_myapp');
 *   const badge = cr.image({ target: 'panel', klass: 'overlay', x: 1700, y: 40, w: 160, h: 64, iw: 160, ih: 64 });
 *   cr.on('layer', (ref, state, reason) => { ... });   // shown, waiting, suspended, stalled, hidden, error
 *   cr.on('target', (name, state, holder, reason, guideDisabled) => { ... });
 *   cr.on('budget', (capKb, maxKb, reason) => { ... });
 *   cr.on('ready', () => cr.pixels(badge, null, rgba));   // after every (re)connect
 *   cr.connect();
 *   ...
 *   cr.pixels(badge, [{ x: 0, y: 0, w: 40, h: 64 }], changedRows);   // only what changed
 *   cr.set(badge, { visible: false, rotate: 15 });
 *
 *   const font = cr.asset({ target: 'panel', format: 'r8', w: 256, h: 128 });
 *   cr.pixels(font, null, glyphs);
 *   const label = cr.effect({ target: 'panel', x: 40, y: 600, w: 300, h: 60, fs: GLYPH_FS, time: true });
 *   cr.bind(label, 'u_atlas', font);
 *   cr.uniform(label, 'u_cells', cells, { type: 'vec4' });
 *   const car = cr.mesh({ target: 'panel', x: 700, y: 200, w: 520, h: 400, cz: 6 });
 *   cr.part(car, 1, { vs: LIT_VS, fs: LIT_FS });
 *   cr.geometry(car, 1, { positions, normals, indices });
 *   cr.animate(car, { part: 1, property: 'rotate', keys: '0:0,0,0 4000:0,360,0', loop: true });
 *   cr.close();
 *
 * Nothing blocks and nothing queues without bound. The client reconnects
 * whenever the service goes, makes every asset and layer again with its last
 * settings: uniforms, mesh parts with their geometry and transforms, binds
 * and animations, and sends each image layer and asset whole; 'ready' then
 * asks the app for anything else. An image layer or asset is kept here
 * whole: what changed since it last went is sent as one update when the
 * socket takes it. A video frame not yet sent is replaced by the next
 * (newest wins). A service that takes the connection but never answers (no
 * hello within HELLO_MS) or stops reading (more than BACKLOG_MAX bytes waiting
 * in the socket) gets a new connection, with the same replay: the client never
 * waits for ever and never holds more than that in memory.
 */
'use strict';

const net = require('net');
const EventEmitter = require('events');

const DEFAULT_PATH = '/dev/shm/cluster-render/render.sock';
const PROTO = 1;
const JSON_T = 0x4a;    /* 'J' */
const FRAME_T = 0x46;   /* 'F' */
const MESH_T = 0x4d;    /* 'M' */
const MAX_DIRTY = 16;
const BACKOFF_MS = [250, 500, 1000, 2000];
const HELLO_MS = 15000;                /* connected but no hello from the service for this long: the connection is made again (long: a service still starting answers late, and a connection given up there is work for it) */
/* Bytes the socket may hold unsent before the connection is made again (a service that stopped reading). Well over the
 * biggest message there is (a whole 1920x720 image, 5.3 MiB, waits there for a moment after every rebuild). */
const BACKLOG_MAX = 16 * 1024 * 1024;
/* The watchdog (see _watch): a socket full that moves nothing for STALL_MS, or a ping (a status request) unanswered for PING_LOST_MS on a
 * connection that has answered before, and the connection is made again (the replay redraws everything). Since the newest value of each
 * uniform waits in memory while the socket is full (0.21.64), the backlog never reached BACKLOG_MAX any more: a service that stopped reading
 * left the cluster frozen for good (the owner's photos, 22 Nov 2026: R and 3 km/h shown in P, standing). */
const WATCH_MS = 1000;
const STALL_MS = 12000;
const PING_MS = 3000;
const PING_LOST_MS = 20000;      // (12 s in 0.22.1, 20 s since 0.22.9: still a drive where it fired twice)
/* (0.22.1, the owner, 23 Nov 2026: "un retour du compteur d'origine pendant quelques secondes, deux fois pendant un trajet". Making a connection
 * again drops its layers until they are sent anew: if the backdrop's goes, BMW's cluster shows for a few seconds. A busy service answers late
 * (its answers come after everything sent before), so a late answer alone is no reason any more: the ping must be unanswered for PING_LOST_MS
 * AND nothing at all must have come back nor left our socket for ALIVE_MS. A full socket must not move for STALL_MS, 8 s instead of 4.) */
const ALIVE_MS = 4000;
const SET_KEYS = ['klass', 'z', 'x', 'y', 'w', 'h', 'visible', 'exclusive', 'prewarm', 'contend', 'guide_hold',
    'opacity', 'rotate', 'sx', 'sy', 'px', 'py', 'others_fps'];
const MESH_KEYS = ['projection', 'fov', 'ortho_h', 'near', 'far', 'cx', 'cy', 'cz', 'crx', 'cry', 'crz'];
const UNIFORM_WIDTH = { float: 1, vec2: 2, vec3: 3, vec4: 4, mat4: 16 };

function message(type, body) {
    const m = Buffer.alloc(5 + body.length);
    m.writeUInt32LE(body.length + 1, 0);
    m[4] = type;
    body.copy(m, 5);
    return m;
}

function jsonMessage(obj) {
    return message(JSON_T, Buffer.from(JSON.stringify(obj), 'utf8'));
}

/* The box around what differs between two pictures of the same size ({ x, y, w, h }, x and w in steps of
 * DIFF_STEP px), or null when they are the same. Rows and row pieces are compared by Buffer.compare. */
const DIFF_STEP = 32;
function diffBox(a, b, iw, ih, bpp) {
    const row = iw * bpp;
    let y0 = -1, y1 = -1;
    for (let y = 0; y < ih; y++) if (a.compare(b, y * row, (y + 1) * row, y * row, (y + 1) * row) !== 0) { if (y0 < 0) y0 = y; y1 = y; }
    if (y0 < 0) return null;
    let x0 = iw, x1 = 0;
    for (let y = y0; y <= y1; y++) {
        for (let x = 0; x < x0; x += DIFF_STEP) {
            const e = Math.min(iw, x + DIFF_STEP);
            if (a.compare(b, y * row + x * bpp, y * row + e * bpp, y * row + x * bpp, y * row + e * bpp) !== 0) { x0 = x; break; }
        }
        for (let e = iw; e > x1; e -= DIFF_STEP) {
            const x = Math.max(0, e - DIFF_STEP);
            if (a.compare(b, y * row + x * bpp, y * row + e * bpp, y * row + x * bpp, y * row + e * bpp) !== 0) { x1 = e; break; }
        }
    }
    if (x1 <= x0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 + 1 };
}

/* A frame message: u32 ref, u64 id, u16 rect count, rects, pixels. */
function frameMessage(ref, id, rects, pixels) {
    const head = 14 + rects.length * 8;
    const body = Buffer.alloc(head + pixels.length);
    body.writeUInt32LE(ref >>> 0, 0);
    body.writeUInt32LE(id % 0x100000000, 4);
    body.writeUInt32LE(Math.floor(id / 0x100000000), 8);
    body.writeUInt16LE(rects.length, 12);
    rects.forEach((r, i) => {
        body.writeUInt16LE(r.x, 14 + i * 8);
        body.writeUInt16LE(r.y, 16 + i * 8);
        body.writeUInt16LE(r.w, 18 + i * 8);
        body.writeUInt16LE(r.h, 20 + i * 8);
    });
    pixels.copy(body, head);
    return message(FRAME_T, body);
}

/* A mesh message: u32 ref, part, vertices, indices, u8 mask, then the
 * float32 arrays and the u16 indices. */
function meshMessage(ref, part, g) {
    const v = g.positions.length / 3;
    const arrays = [g.positions, g.normals, g.texcoords, g.colors].filter((a) => a && a.length);
    const floats = arrays.reduce((n, a) => n + a.length, 0);
    const body = Buffer.alloc(17 + floats * 4 + g.indices.length * 2);
    body.writeUInt32LE(ref >>> 0, 0);
    body.writeUInt32LE(part >>> 0, 4);
    body.writeUInt32LE(v, 8);
    body.writeUInt32LE(g.indices.length, 12);
    body[16] = (g.normals && g.normals.length ? 1 : 0) | (g.texcoords && g.texcoords.length ? 2 : 0) |
        (g.colors && g.colors.length ? 4 : 0);
    let off = 17;
    arrays.forEach((a) => { for (let i = 0; i < a.length; i++, off += 4) body.writeFloatLE(a[i], off); });
    for (let i = 0; i < g.indices.length; i++, off += 2) body.writeUInt16LE(g.indices[i], off);
    return message(MESH_T, body);
}

function flag(v) { return v ? 1 : 0; }

class ClusterRender extends EventEmitter {
    constructor(app, socketPath) {
        super();
        this.app = app;
        this.path = socketPath || DEFAULT_PATH;
        this.sock = null;
        this.ready = false;
        this.closed = true;
        this.backoff = 0;
        this.timer = null;
        this.layers = new Map();     /* ref -> { kind, opts, uniforms, parts, binds, anims, image, dirty, whole } */
        this.nextRef = 1;
        this.hosts = new Map();      /* "<into>|<target>" -> the host message wanted (host()) */
        this.pxSent = 0;             /* bytes of pictures written to the service since the start */
        this.pendingFrames = new Map();   /* ref -> frame message waiting for the socket */
        this.blocked = false;
        this.inbuf = Buffer.alloc(0);
        this.backend = '';
        this.targets = '';
    }

    connect() {
        this.closed = false;
        this._open();
    }

    close() {
        this.closed = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.helloTimer = null;
        if (this.watchT) clearInterval(this.watchT);
        this.watchT = null;
        if (this.sock) this.sock.destroy();
        this.sock = null;
        this.ready = false;
    }

    /* Once a second: a stalled connection is made again (see STALL_MS). */
    _watch() {
        const s = this.sock;
        if (!s || !this.connected || this.corked) { this.stallAt = 0; return; }
        if (this._waitTarget()) { this.stallAt = 0; this.asked = []; return; }      // (see _event 'target')
        const now = Date.now();
        const n = s.bufferSize !== undefined ? s.bufferSize : s.writableLength;
        if (n < (this.lastLen || 0)) this.drainAt = now;      // bytes left our socket since the last look: the service reads
        this.lastLen = n;
        if (this.blocked && n > 0) {
            if (!this.stallAt || n < this.stallLen) { this.stallAt = now; this.stallLen = n; }      // (bytes leaving: it moves, slowly)
            else if (now - this.stallAt >= STALL_MS) { this._restart('socket full, nothing read for ' + Math.round((now - this.stallAt) / 1000) + ' s'); return; }
        } else this.stallAt = 0;
        if (!this.ready) return;
        const q = this.asked || [];
        const first = q.find((a) => a.kind === 'ping');
        const alive = now - (this.inAt || 0) < ALIVE_MS || now - (this.drainAt || 0) < ALIVE_MS;
        if (first && this.pongs > 0 && now - first.t >= PING_LOST_MS && !alive) { this._restart('no answer for ' + Math.round((now - first.t) / 1000) + ' s'); return; }
        if (now - (this.pingAt || 0) >= PING_MS && q.length < 4) {
            this.pingAt = now;
            q.push({ kind: 'ping', t: now }); this.asked = q;
            this._send({ op: 'status' });
        }
    }

    /* A target one of our layers draws on is not shown now (BMW or another app has it): the watchdog waits. */
    _waitTarget() {
        const ns = this.notShown;
        if (!ns || !Object.keys(ns).length) return false;
        for (const l of this.layers.values()) if (l.opts && ns[l.opts.target]) return true;
        return false;
    }

    _restart(why) {
        this.restarts = (this.restarts || 0) + 1;
        this.lastRestart = why;
        this.stallAt = 0; this.asked = []; this.pongs = 0;
        this.emit('stalled', why);
        if (this.sock) this.sock.destroy();
    }

    _open() {
        if (this.closed || this.sock) return;
        const sock = net.connect(this.path);
        this.sock = sock;
        this.blocked = false;
        this.connected = false;
        this.inbuf = Buffer.alloc(0);
        sock.on('connect', () => {
            /* Everything made before now goes in the replay below. */
            this.connected = true;
            if (this.helloTimer) clearTimeout(this.helloTimer);
            this.helloTimer = setTimeout(() => { this.helloTimer = null; if (this.sock === sock && !this.ready) sock.destroy(); }, HELLO_MS);
            if (this.helloTimer.unref) this.helloTimer.unref();
            this._send({ op: 'hello', app: this.app, proto: PROTO });
            this.asked = []; this.pongs = 0; this.stallAt = 0; this.stallLen = 0; this.pingAt = Date.now(); this.notShown = {};
            if (!this.watchT) { this.watchT = setInterval(() => this._watch(), WATCH_MS); if (this.watchT.unref) this.watchT.unref(); }
            /* Assets first, so binds find them; binds and animations once
             * every layer and part is made. */
            [true, false].forEach((assets) => this.layers.forEach((l, ref) => {
                if ((l.kind === 'asset') !== assets) return;
                this._send(this._layerMsg(ref, l));
                l.parts.forEach((p) => {
                    this._send(p.msg);
                    if (p.geometry) this._write(p.geometry);
                    if (p.transform) this._send(p.transform);
                });
                Object.keys(l.uniforms).forEach((k) => this._send(l.uniforms[k]));
                if ((l.kind === 'image' || l.kind === 'asset') && l.have) { l.whole = true; l.dirty = []; l.dirtyBytes = 0; }
            }));
            this.layers.forEach((l) => Object.keys(l.binds).forEach((k) => this._send(l.binds[k].msg)));
            this.layers.forEach((l) => l.anims.forEach((m) => this._send(m)));
        });
        /* A socket close() let go is not this.sock any more: its late events
         * are ignored. */
        sock.on('data', (d) => { if (this.sock === sock) this._data(d); });
        sock.on('drain', () => { if (this.sock === sock) { this.blocked = false; this._pump(); } });
        sock.on('error', () => {});
        sock.on('close', () => {
            if (this.sock !== sock) return;
            const wasReady = this.ready;
            this.sock = null;
            if (this.pendingUni) this.pendingUni.clear();       // (the replay on the next connect sends every layer's newest uniforms)
            this.asked = [];
            this.ready = false;
            this.connected = false;
            this.corked = 0;
            this.corkSock = null;
            if (this.helloTimer) clearTimeout(this.helloTimer);
            this.helloTimer = null;
            this.pendingFrames.clear();
            if (wasReady) this.emit('disconnected');
            if (this.closed) return;
            const ms = BACKOFF_MS[Math.min(this.backoff, BACKOFF_MS.length - 1)];
            this.backoff++;
            this.timer = setTimeout(() => { this.timer = null; this._open(); }, ms);
        });
    }

    _data(d) {
        this.inAt = Date.now();                                  // anything back from the service: it is alive (see _watch)
        this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, d]) : d;
        let off = 0;
        while (this.inbuf.length - off >= 5) {
            const len = this.inbuf.readUInt32LE(off);
            if (len < 1 || len > 8 * 1024 * 1024) { this.sock.destroy(); return; }
            if (this.inbuf.length - off < 4 + len) break;
            const type = this.inbuf[off + 4];
            const body = this.inbuf.slice(off + 5, off + 4 + len);
            off += 4 + len;
            if (type !== JSON_T) continue;
            let ev;
            try { ev = JSON.parse(body.toString('utf8')); } catch (e) { continue; }
            this._event(ev);
        }
        this.inbuf = this.inbuf.slice(off);
    }

    _event(ev) {
        if (ev.ev === 'hello') {
            this.backend = ev.backend;
            this.targets = ev.targets;
            /* What this service knows (PROTOCOL.md "hello"): a layer's others_fps only where it says so. */
            this.othersFps = ev.others_fps === 1;
            /* "Hosting from layers": a theme's layers place another target's picture (the phone's map) in their own scene; `hide` shows it
             * nowhere. The hosts wanted are sent (again) once the service says it takes them. */
            this.hostLayers = ev.host_layers === 1;
            this.hostHide = ev.host_hide === 1;
            const map = /(?:^|,)map:(\d+)x(\d+)/.exec(String(ev.targets || ''));
            this.mapSize = map ? [Number(map[1]), Number(map[2])] : null;
            if (this.hostLayers) this.hosts.forEach((h) => this._send(this._hostMsg(h.into, h.w)));
            this.ready = true;
            this.backoff = 0;
            if (this.helloTimer) clearTimeout(this.helloTimer);
            this.helloTimer = null;
            this._pump();
            this.emit('ready');
        } else if (ev.ev === 'layer') {
            this.emit('layer', ev.ref, ev.state, ev.reason);
        } else if (ev.ev === 'target') {
            // a target not shown (BMW or another app has the screen): cluster-render may well leave us unanswered then, and making the
            // connection again would only add a gap of our own when it comes back (0.22.9, owner, 23 Nov 2026: "2 connexions figées refaites"
            // on a drive where the stock cluster came back twice). The watchdog waits while any target is not shown.
            this.notShown = this.notShown || {};
            if (ev.state === 'shown') delete this.notShown[ev.target]; else this.notShown[ev.target] = true;
            if (!this._waitTarget()) { this.asked = []; this.pingAt = Date.now(); this.stallAt = 0; }
            this.emit('target', ev.target, ev.state, ev.holder, ev.reason, ev.guide_disabled === 1);
        } else if (ev.ev === 'hosting') {
            this.emit('hosting', ev.target, ev.into, ev.state, ev.reason, ev.by);
        } else if (ev.ev === 'budget') {
            this.emit('budget', ev.cap_kb_per_s, ev.max_kb_per_s, ev.reason);
        } else if (ev.ev === 'error') {
            // a layer or an asset the service refused does not exist there: forgotten here too, so nothing more goes out for it (its uniforms and
            // pixels, a drop the service would refuse again, a replay after a reconnect) and the app sees it is not there (has())
            if ((ev.op === 'layer' || ev.op === 'asset') && this.layers.has(ev.ref)) { this.layers.delete(ev.ref); this.pendingFrames.delete(ev.ref); }
            /* a refused host is ended on the service: forgotten here too (PROTOCOL.md "Hosting from layers", End) */
            if (ev.op === 'host' && ev.into && ev.target) this.hosts.delete(ev.into + '|' + ev.target);
            this.emit('refused', ev.op, ev.ref, ev.reason);
        } else if (ev.ev === 'status') {
            /* the answers come in the order asked: our pings (see _watch) are not passed on */
            const a = this.asked && this.asked.length ? this.asked.shift() : null;
            if (a && a.kind === 'ping') { this.pongs++; this.rtt = Date.now() - a.t; return; }
            this.emit('status', ev.text);
        }
    }

    _send(obj) { this._write(jsonMessage(obj)); }

    _write(m) {
        if (!this.sock || !this.connected) return;
        if (!this.sock.write(m)) { this.blocked = true; this._backlog(); }
    }

    /* The service stopped reading: what waits in the socket is let go with the
     * connection (the 'close' handler connects again and replays the state),
     * instead of growing until the app is out of memory. Not while corked: a
     * rebuild's messages wait there on purpose, for a moment. */
    _backlog() {
        const s = this.sock;
        if (!s || this.corked) return;
        const n = s.bufferSize !== undefined ? s.bufferSize : s.writableLength;
        if (n > BACKLOG_MAX) { this.stalls = (this.stalls || 0) + 1; s.destroy(); }
    }

    /* Writes frames while the socket takes them: image changes first, then
     * the newest video frame of each layer. */
    _pump() {
        if (!this.sock || !this.ready) return;
        /* the newest value of each uniform held while the socket was full (see uniform): first, they are small and they are the gauges */
        if (this.pendingUni && this.pendingUni.size) {
            for (const [k, m] of Array.from(this.pendingUni.entries())) {
                if (this.blocked) break;
                this.pendingUni.delete(k);
                const l = this.layers.get(m.ref);
                if (!l) continue;
                if (!this.sock.write(jsonMessage(m))) this.blocked = true;
            }
        }
        /* Round robin: start after the layer written last. In the map's order, a layer that changes all the time
         * (ShakTheme's speed limit ring flashing over the limit) and comes first took every write the socket
         * allowed while the service throttled us, and a layer after it on the same connection (the speed) waited:
         * the owner saw the speed freeze while the ring flashed (22 Nov 2026). */
        const all = Array.from(this.layers.entries());
        const start = all.length ? (all.findIndex(([ref]) => ref === this.lastPumped) + 1) % all.length : 0;
        all.slice(start).concat(all.slice(0, start)).forEach(([ref, l]) => {
            if (this.blocked || (l.kind !== 'image' && l.kind !== 'asset') || !(l.whole || l.dirty.length)) return;
            const rects = l.whole ? [] : l.dirty;
            let px;
            if (l.whole) {
                px = l.image;
            } else {
                const parts = [];
                rects.forEach((r) => {
                    for (let y = 0; y < r.h; y++) {
                        const start = ((r.y + y) * l.iw + r.x) * l.bpp;
                        parts.push(l.image.slice(start, start + r.w * l.bpp));
                    }
                });
                px = Buffer.concat(parts);
            }
            l.whole = false;
            l.dirty = [];
            l.dirtyBytes = 0;
            this.lastPumped = ref;
            this.pxSent += px.length;          /* (what this client uploads: the pictures; hud.js shows the rate) */
            if (!this.sock.write(frameMessage(ref, 0, rects, px))) this.blocked = true;
        });
        for (const ref of Array.from(this.pendingFrames.keys())) {
            if (this.blocked) break;
            const m = this.pendingFrames.get(ref);
            this.pendingFrames.delete(ref);
            this.pxSent += m.length;
            if (!this.sock.write(m)) this.blocked = true;
        }
    }

    _layerMsg(ref, l) {
        const o = l.opts;
        if (l.kind === 'asset') {
            return { op: 'asset', ref: ref, target: o.target, format: o.format || 'rgba8', w: o.w, h: o.h,
                sampling: o.sampling || 'nearest', wrap: o.wrap || 'clamp' };
        }
        const m = { op: 'layer', ref: ref, target: o.target, kind: l.kind };
        this._setFields(m, o);
        if (l.kind === 'video') {
            ['vw', 'vh', 'fps', 'level_bits', 'dirty_threshold', 'settle_ms', 'stall_ms'].forEach((k) => {
                if (o[k] !== undefined) m[k] = o[k];
            });
            if (o.pan_blocks !== undefined) m.pan_blocks = flag(o.pan_blocks);
        } else if (l.kind === 'image') {
            m.iw = o.iw;
            m.ih = o.ih;
            if (o.fps !== undefined) m.fps = o.fps;
            if (o.sampling) m.sampling = o.sampling;
        } else if (l.kind === 'mesh') {
            MESH_KEYS.forEach((k) => { if (o[k] !== undefined) m[k] = o[k]; });
        } else {
            m.fs = o.fs;
            if (o.vs) m.vs = o.vs;
            if (o.time_fps !== undefined) m.time_fps = o.time_fps;
            if (o.time) m.time = 1;
        }
        return m;
    }

    _setFields(m, o) {
        SET_KEYS.forEach((k) => {
            if (o[k] === undefined) return;
            const key = k === 'klass' ? 'class' : k;
            m[key] = typeof o[k] === 'boolean' ? flag(o[k]) : o[k];
        });
    }

    _uniformMsg(ref, name, v) {
        return { op: 'uniform', ref: ref, name: name, v: v.join(' ') };
    }

    _add(kind, opts) {
        const o = Object.assign({}, opts);
        const l = { kind: kind, opts: o, uniforms: {}, parts: new Map(), binds: {}, anims: new Map(), nextAnim: 1,
            dirty: [], dirtyBytes: 0, whole: false, have: false };
        if (kind === 'image') {
            o.iw = o.iw || o.w;
            o.ih = o.ih || o.h;
            if (!(o.iw > 0 && o.ih > 0 && o.iw <= 1920 && o.ih <= 720)) return 0;
            l.iw = o.iw;
            l.ih = o.ih;
            l.bpp = 4;
        } else if (kind === 'asset') {
            l.bpp = o.format === 'r8' ? 1 : 4;
            if (!(o.w > 0 && o.h > 0 && o.w <= 2048 && o.h <= 2048 && o.w * o.h * l.bpp <= 1920 * 720 * 4)) return 0;
            l.iw = o.w;
            l.ih = o.h;
        }
        if (l.bpp) l.image = Buffer.alloc(l.iw * l.ih * l.bpp);
        const ref = this.nextRef++;
        this.layers.set(ref, l);
        if (this.sock) this._send(this._layerMsg(ref, l));
        return ref;
    }

    /* opts: target, klass, z, x, y, w, h, visible, exclusive, prewarm,
     * contend, guide_hold, opacity, rotate, sx, sy, px, py, then per kind (see
     * PROTOCOL.md); an image's iw and ih default to its w and h; an
     * effect's time: true takes u_time from the renderer's clock. A mesh's:
     * projection, fov, ortho_h, near, far and its camera cx, cy, cz, crx,
     * cry, crz (degrees, right-handed). Returns the layer's ref, 0 when
     * refused. */
    video(opts) { return this._add('video', opts); }
    image(opts) { return this._add('image', opts); }
    effect(opts) { return this._add('effect', opts); }
    mesh(opts) { return this._add('mesh', opts); }
    /* opts: target, format ('rgba8', 'r8'), w, h (up to 2048), sampling
     * ('nearest', 'bilinear'), wrap ('clamp', 'repeat'). */
    asset(opts) { return this._add('asset', opts); }

    set(ref, opts) {
        const l = this.layers.get(ref);
        if (!l || l.kind === 'asset') return;
        const keys = l.kind === 'mesh' ? SET_KEYS.concat(MESH_KEYS) : SET_KEYS;
        keys.forEach((k) => { if (opts[k] !== undefined) l.opts[k] = opts[k]; });
        const m = { op: 'set', ref: ref };
        this._setFields(m, opts);
        if (l.kind === 'mesh') MESH_KEYS.forEach((k) => { if (opts[k] !== undefined) m[k] = opts[k]; });
        this._send(m);
    }

    /* values: 1-4 numbers; or, with opts.type ('float', 'vec2', 'vec3',
     * 'vec4', 'mat4'), whole elements of it, up to 1024 numbers: an array
     * uniform. opts.part: a mesh layer's part. */
    uniform(ref, name, values, opts) {
        const l = this.layers.get(ref);
        const o = opts || {};
        if (!l || !values.length) return;
        const m = this._uniformMsg(ref, name, values);
        if (o.type) {
            const w = UNIFORM_WIDTH[o.type];
            if ((l.kind !== 'effect' && l.kind !== 'mesh') || !w || values.length > 1024 || values.length % w) return;
            m.type = o.type;
        } else if ((l.kind !== 'effect' && l.kind !== 'mesh') || values.length > 4) return;
        if (o.part) m.part = o.part;
        const key = (o.part || 0) + ':' + name, prev = l.uniforms[key];
        /* The layer already holds this value (the service keeps a uniform until it is set again, and the replay on a reconnect sends
         * l.uniforms): a gauge loop that sets every uniform of every layer at 50 Hz sends only the ones that changed. */
        if (prev && prev.v === m.v && prev.type === m.type) return;
        l.uniforms[key] = m;
        /* While the service is not taking our writes (the socket is full), a uniform is not queued behind the others: only its newest
         * value waits, and goes out first when the socket drains. Queued, every value of a 50 Hz gauge loop waited its turn behind the
         * older ones, and the cluster showed the speed and the rpm seconds late (the owner's car, 22 Nov 2026: "tout est lent, il y a
         * de la latence"). */
        if (this.blocked && this.sock && this.connected) { (this.pendingUni || (this.pendingUni = new Map())).set(ref + '|' + key, m); return; }
        this._send(m);
    }

    /* The effect layer's (or mesh part's) sampler samples the asset. */
    bind(ref, sampler, asset, part) {
        const l = this.layers.get(ref), a = this.layers.get(asset);
        if (!l || !a || a.kind !== 'asset') return;
        const m = { op: 'bind', ref: ref, sampler: sampler, asset: asset };
        if (part) m.part = part;
        l.binds[(part || 0) + ':' + sampler] = { asset: asset, msg: m };
        this._send(m);
    }

    /* A mesh layer's part, numbered from 1: opts vs, fs, depth, cull
     * ('back', 'front', 'none'), blend ('alpha', 'add', 'none'). */
    part(ref, part, opts) {
        const l = this.layers.get(ref);
        if (!l || l.kind !== 'mesh' || !(part > 0) || l.parts.has(part)) return false;
        const m = { op: 'part', ref: ref, part: part, vs: opts.vs, fs: opts.fs };
        if (opts.depth !== undefined) m.depth = flag(opts.depth);
        if (opts.cull) m.cull = opts.cull;
        if (opts.blend) m.blend = opts.blend;
        l.parts.set(part, { msg: m, geometry: null, transform: null });
        this._send(m);
        return true;
    }

    /* g: positions (xyz), normals (xyz), texcoords (uv), colors (rgba) per
     * vertex, the last three optional, and indices (triangles). The service
     * takes a part's new geometry at most once a second. */
    geometry(ref, part, g) {
        const l = this.layers.get(ref);
        const p = l && l.parts.get(part);
        const v = g.positions.length / 3;
        const per = (a, n) => !a || !a.length || a.length === v * n;
        if (!p || !(v >= 1 && v <= 65535 && Number.isInteger(v)) || !per(g.normals, 3) || !per(g.texcoords, 2) ||
            !per(g.colors, 4) || !(g.indices.length >= 3 && g.indices.length % 3 === 0 && g.indices.length <= 196605)) {
            return false;
        }
        for (let i = 0; i < g.indices.length; i++) if (!(g.indices[i] < v)) return false;
        p.geometry = meshMessage(ref, part, g);
        this._write(p.geometry);
        return true;
    }

    /* t: tx, ty, tz, rx, ry, rz (degrees, right-handed), sx, sy, sz.
     * False, and nothing sent, when a value is out of the service's range. */
    transform(ref, part, t) {
        const l = this.layers.get(ref);
        const p = l && l.parts.get(part);
        if (!p) return false;
        const keys = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz', 'sx', 'sy', 'sz'].filter((k) => t[k] !== undefined);
        if (!keys.every((k) => typeof t[k] === 'number' && Math.abs(t[k]) <= (k[0] === 'r' ? 36000 : 1000000)))
            return false;
        /* The service merges each transform into the part's pose, so the
         * replay carries every field set so far. */
        p.transform = p.transform || { op: 'transform', ref: ref, part: part };
        keys.forEach((k) => { p.transform[k] = t[k]; });
        this._send(p.transform);
        return true;
    }

    /* opts: part, property ('rotate', 'translate', 'scale', 'uniform'),
     * name (the uniform's), keys ("t:v[,v,v] ..." or [[t, v...], ...], t in
     * ms), loop, interp ('linear', 'step'). Returns the animation's number,
     * 0 when refused here. */
    animate(ref, opts) {
        const l = this.layers.get(ref);
        if (!l || !opts.property || !opts.keys) return 0;
        const keys = typeof opts.keys === 'string' ? opts.keys
            : opts.keys.map((k) => k[0] + ':' + k.slice(1).join(',')).join(' ');
        const anim = l.nextAnim++;
        const m = { op: 'animate', ref: ref, anim: anim, property: opts.property, keys: keys,
            loop: flag(opts.loop), interp: opts.interp || 'linear' };
        if (opts.part) m.part = opts.part;
        if (opts.name) m.name = opts.name;
        l.anims.set(anim, m);
        this._send(m);
        return anim;
    }

    stop(ref, anim) {
        const l = this.layers.get(ref);
        if (!l || !l.anims.delete(anim)) return;
        this._send({ op: 'stop', ref: ref, anim: anim });
    }

    /* A layer or an asset; an asset a layer samples stays (the service
     * refuses it). */
    drop(ref) {
        if (!this.layers.has(ref)) return;
        let sampled = false;
        this.layers.forEach((l) => Object.keys(l.binds).forEach((k) => { sampled = sampled || l.binds[k].asset === ref; }));
        if (!sampled) this.layers.delete(ref);
        this.pendingFrames.delete(ref);
        this._send({ op: 'drop', ref: ref });
    }

    /** The layer or asset is held here (made and not dropped, nor refused by the service). */
    has(ref) { return this.layers.has(ref); }
    /* This client's layers on `into` host the target o.target at x, y, w, h (the part src_x, src_y, src_w, src_h of its picture), shown or,
     * with shown false and hide true, shown nowhere (PROTOCOL.md "Hosting from layers"). Sent again only when something changed; kept for a
     * reconnect. Nothing is sent to a service that does not take it. Returns whether the service takes it. */
    host(into, o) {
        const w = { target: o.target, x: o.x, y: o.y, w: o.w, h: o.h, src_x: o.src_x, src_y: o.src_y, src_w: o.src_w, src_h: o.src_h, shown: o.shown !== false, hide: !!o.hide };
        const key = into + '|' + o.target, was = this.hosts.get(key);
        if (was && JSON.stringify(was.w) === JSON.stringify(w)) return this.hostLayers === true;
        this.hosts.set(key, { into: into, w: w });
        if (this.hostLayers === true) this._send(this._hostMsg(into, w));
        return this.hostLayers === true;
    }
    /* (`hide` only to a service whose hello has host_hide 1: an older one puts a host with shown 0 back on its own target) */
    _hostMsg(into, w) {
        const m = { op: 'host', into: into, target: w.target, x: w.x, y: w.y, w: w.w, h: w.h, src_x: w.src_x, src_y: w.src_y, src_w: w.src_w, src_h: w.src_h, shown: flag(w.shown) };
        if (w.hide && !w.shown && this.hostHide) m.hide = 1;
        return m;
    }
    unhost(into, target) {
        if (!this.hosts.delete(into + '|' + target)) return;
        if (this.hostLayers === true) this._send({ op: 'unhost', into: into, target: target });
    }

    /* 'image', 'effect', 'video', 'mesh', 'asset', or undefined: a layer's opacity fades images only, an effect has its own uniform. */
    kindOf(ref) { const l = this.layers.get(ref); return l ? l.kind : undefined; }

    frameBytes(ref) {
        const l = this.layers.get(ref);
        if (!l) return 0;
        if (l.kind === 'video') {
            const w = l.opts.vw || 1088, h = l.opts.vh || 480;
            return w * (h + (h >> 1));
        }
        return l.image ? l.image.length : 0;
    }

    /* A video frame: the whole 4:2:0 atlas. False while not connected. */
    frame(ref, atlas, id) {
        const l = this.layers.get(ref);
        if (!this.ready || !l || l.kind !== 'video' || atlas.length !== this.frameBytes(ref)) return false;
        this.pendingFrames.set(ref, frameMessage(ref, id || 0, [], atlas));
        this._pump();
        return true;
    }

    /* An image or asset update: rects ([{x, y, w, h}]) with their rows
     * packed one rect after another in px, or no rects (null) and the whole
     * image. */
    pixels(ref, rects, px) {
        const l = this.layers.get(ref);
        if (!l || !l.image) return false;
        const iw = l.iw, ih = l.ih, bpp = l.bpp;
        if (!rects || !rects.length) {
            if (px.length !== l.image.length) return false;
            /* The same picture as the service already has (a layer kept through a rebuild): nothing to send. */
            if (l.have && !l.whole && !l.dirty.length && px.equals(l.image)) return true;
            /* Nearly the same (a kept sheet whose speed moved on between two paints): only the box around what
             * differs goes, not the whole sheet (up to 1 MB for the sake of one number, at each change of view
             * or of the map while driving). Found in steps of DIFF_STEP px; over a third of the image, the whole. */
            if (l.have && !l.whole && l.kind === 'image') {
                const d = diffBox(px, l.image, iw, ih, bpp);
                if (!d) return true;
                if (d.w * d.h * 3 <= iw * ih) {
                    const part = Buffer.allocUnsafe(d.w * d.h * bpp);
                    for (let y = 0; y < d.h; y++) px.copy(part, y * d.w * bpp, ((d.y + y) * iw + d.x) * bpp, ((d.y + y) * iw + d.x + d.w) * bpp);
                    return this.pixels(ref, [d], part);
                }
            }
            px.copy(l.image);
            l.whole = true;
            l.dirty = [];
            l.dirtyBytes = 0;
        } else {
            let need = 0;
            for (const r of rects) {
                if (!(r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.x + r.w <= iw && r.y + r.h <= ih)) return false;
                need += r.w * r.h * bpp;
            }
            if (need !== px.length) return false;
            let off = 0;
            for (const r of rects) {
                for (let y = 0; y < r.h; y++) {
                    px.copy(l.image, ((r.y + y) * iw + r.x) * bpp, off, off + r.w * bpp);
                    off += r.w * bpp;
                }
                if (l.whole) continue;
                /* An update of rects (8 bytes of header each) never outgrows
                 * the whole image, which is within the service's message
                 * limit. */
                l.dirtyBytes += r.w * r.h * bpp;
                if (l.dirty.length >= MAX_DIRTY || l.dirtyBytes + 8 * (l.dirty.length + 1) >= l.image.length) {
                    l.whole = true;
                    l.dirty = [];
                    l.dirtyBytes = 0;
                } else l.dirty.push(r);
            }
        }
        l.have = true;
        this._pump();
        return true;
    }

    status() { if (this.connected) (this.asked = this.asked || []).push({ kind: 'user' }); this._send({ op: 'status' }); }

    /* Holds every write until uncork(): the messages go out together, in the same order. A theme rebuilt drops its layers and makes new
     * ones; written one by one, the service could draw a frame between the drops and the new layers (the cluster showed nothing for a
     * moment: a flicker). Nested calls count; uncork() as many times as cork(). Nothing to do while not connected (nothing is written). */
    cork() {
        if (!this.sock || !this.connected) return false;
        this.corked = (this.corked || 0) + 1;
        if (this.corked === 1) { this.corkSock = this.sock; this.sock.cork(); }
        return true;
    }

    uncork() {
        if (!this.corked) return;
        this.corked--;
        if (this.corked === 0) { const s = this.corkSock; this.corkSock = null; if (s) s.uncork(); this._backlog(); }
    }
}

module.exports = { ClusterRender, DEFAULT_PATH, HELLO_MS, BACKLOG_MAX };
