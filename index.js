'use strict';

const { createWriteStream, createReadStream } = require('fs');
const { mkdir, unlink, readdir, stat } = require('fs/promises');
const { join, basename } = require('path');
const { spawn } = require('child_process');
const { tmpdir, freemem, totalmem } = require('os');

(function checkOpus() {
  for (const name of ['@discordjs/opus', 'node-opus', 'opusscript']) {
    try { require(name); return; } catch (e) {}
  }
  console.error('opus decoder not found: run "npm install" with the updated package.json (Katabump: upload package.json, delete node_modules, then Restart)');
  process.exit(1);
})();

const { Client } = require('discord.js-selfbot-v13');
const FormData = require('form-data');
const axios = require('axios');

const CONFIG = {
  TOKEN: '',
  GUILD: '',
  CHANNEL: '',
  WEBHOOK: '',
  BITRATE: '192k',
  LOG_LEVEL: 'info',
  MIN_DURATION_S: 2,
  MAX_SESSION_MS: 21600000,
  UPLOAD_CONCURRENCY: 2,
};

const cleanToken = raw => {
  if (!raw) return '';
  let v = String(raw).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  v = v.replace(/^(Bot|Bearer)\s+/i, '').replace(/\s+/g, '');
  return v;
};
const idFrom = (raw, isGuild) => {
  const url = String(raw || '').match(/channels\/(\d{17,20})\/(\d{17,20})/);
  if (url) return isGuild ? url[1] : url[2];
  if (!raw) return '';
  const m = String(raw).match(/\d{17,20}/);
  return m ? m[0] : String(raw).trim();
};
const clampInt = (v, d, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

const C = Object.freeze({
  TOKEN: cleanToken(CONFIG.TOKEN),
  GUILD: idFrom(CONFIG.GUILD, true),
  CHANNEL: idFrom(CONFIG.CHANNEL, false),
  WEBHOOK: String(CONFIG.WEBHOOK || '').trim(),
  DIR: join(__dirname, 'recordings'),
  TMP: join(tmpdir(), 'dvc-rec'),
  BITRATE: String(CONFIG.BITRATE || '192k'),
  UPLOAD_CONCURRENCY: clampInt(CONFIG.UPLOAD_CONCURRENCY, 2, 1, 8),
  REJOIN_BASE_MS: 1500,
  REJOIN_MAX_MS: 60000,
  KEEPALIVE_MS: 10000,
  HEALTH_MS: 60000,
  SHUTDOWN_WAIT_MS: 45000,
  MIN_DURATION_S: clampInt(CONFIG.MIN_DURATION_S, 2, 0, 3600),
  MAX_SESSION_MS: clampInt(CONFIG.MAX_SESSION_MS, 21600000, 60000, 86400000),
  AUTO_CLEAN_TMP_MS: 600000,
  RETRY_UPLOAD: 4,
  JOIN_COOLDOWN_MS: 2500,
  MAX_UPLOAD_BYTES: 24 << 20,
  SPLIT_SEGMENT_S: 540,
  LOG: String(CONFIG.LOG_LEVEL || 'info').toLowerCase(),
});

const missing = [];
if (!C.TOKEN) missing.push('TOKEN');
if (!C.GUILD) missing.push('GUILD');
if (!C.CHANNEL) missing.push('CHANNEL');
if (!C.WEBHOOK) missing.push('WEBHOOK');
if (missing.length) {
  console.error('index.js at the top: CONFIG is empty: ' + missing.join(', ') + ' - fill them in and restart');
  process.exit(1);
}
if (!/^https:\/\/discord\.com\/api\/webhooks\//.test(C.WEBHOOK)) {
  console.error('CONFIG.WEBHOOK is not a Discord webhook URL');
  process.exit(1);
}
if (!/^\d{17,20}$/.test(C.GUILD) || !/^\d{17,20}$/.test(C.CHANNEL)) {
  console.error('CONFIG.GUILD / CONFIG.CHANNEL must be 17-20 digit IDs (a channel URL is also accepted)');
  process.exit(1);
}
if (C.TOKEN.length < 24 || /YOUR_|example|password/i.test(C.TOKEN)) {
  console.error('CONFIG.TOKEN does not look like a user token (too short or placeholder). Set the real user token, not a bot token or password.');
  process.exit(1);
}

const LV = { debug: 0, info: 1, warn: 2, error: 3 };
const lv = LV[C.LOG] ?? 1;
const t = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const L = {
  d: (...a) => lv <= 0 && console.debug('[' + t() + '] D', ...a),
  i: (...a) => lv <= 1 && console.info('[' + t() + '] I', ...a),
  w: (...a) => lv <= 2 && console.warn('[' + t() + '] W', ...a),
  e: (...a) => lv <= 3 && console.error('[' + t() + '] E', ...a),
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ensure = p => mkdir(p, { recursive: true });
const uid = id => id + '_' + Date.now() + '_' + process.hrtime.bigint().toString(36);
const fmt = s => (s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + (s % 60 ? (s % 60) + 's' : ''));
const PROTECTED = new Set();

class Queue {
  constructor(n) {
    this.n = n;
    this.r = 0;
    this.q = [];
  }
  add(fn) {
    return new Promise((ok, no) => {
      this.q.push({ fn, ok, no });
      this.pump();
    });
  }
  pump() {
    while (this.r < this.n && this.q.length) {
      const { fn, ok, no } = this.q.shift();
      this.r++;
      Promise.resolve()
        .then(fn)
        .then(ok, no)
        .finally(() => {
          this.r--;
          this.pump();
        });
    }
  }
  get size() {
    return this.q.length + this.r;
  }
}

class Hook {
  constructor(url) {
    this.url = url;
    this.http = axios.create({
      timeout: 120000,
      maxContentLength: 50 << 20,
      maxBodyLength: 50 << 20,
      maxRedirects: 0,
    });
  }
  async sendText(text) {
    const res = await this.http.post(this.url, { content: text });
    return res.status;
  }
  async send(file, meta, attempt) {
    if (!meta) meta = {};
    if (!attempt) attempt = 1;
    try {
      const form = new FormData();
      const name = basename(file);
      const lines = ['**録音完了**'];
      if (meta.tag) lines.push('User: **' + meta.tag + '**');
      else if (meta.userId) lines.push('User: <@' + meta.userId + '>');
      if (meta.sec != null) lines.push('Duration: `' + fmt(meta.sec) + '`');
      if (meta.part) lines.push('Part: `' + meta.part + '`');
      lines.push('File: `' + name + '`');
      form.append('content', lines.join('\n'));
      form.append('file', createReadStream(file), { filename: name, contentType: 'audio/mpeg' });
      const res = await this.http.post(this.url, form, { headers: form.getHeaders() });
      return res.status;
    } catch (e) {
      const status = e && e.response && e.response.status;
      const body = e && e.response && e.response.data ? String(typeof e.response.data === 'string' ? e.response.data : JSON.stringify(e.response.data)).slice(0, 200) : '';
      const detail = 'webhook HTTP ' + (status || '?') + (body ? ' ' + body : '') + ': ' + e.message;
      if (status === 404) {
        e.message = detail + ' (webhook deleted or wrong URL - reissue it and fix CONFIG.WEBHOOK)';
        throw e;
      }
      if (status && status >= 400 && status < 500 && status !== 429) { e.message = detail; throw e; }
      if (attempt < C.RETRY_UPLOAD) {
        L.w('upload retry ' + attempt + ': ' + detail);
        await sleep(1500 * attempt);
        return this.send(file, meta, attempt + 1);
      }
      e.message = detail;
      throw e;
    }
  }
}

let FFMPEG = 'ffmpeg';
try { FFMPEG = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

function runFfmpeg(args) {
  return new Promise(function (ok, no) {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', function (d) { err = (err + d).slice(-1000); });
    p.on('close', function (c) {
      if (c === 0) ok();
      else no(new Error('ffmpeg ' + c + ': ' + err.slice(-300)));
    });
    p.on('error', no);
  });
}

function toMp3(pcm, mp3) {
  return runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', pcm, '-c:a', 'libmp3lame', '-b:a', C.BITRATE, mp3]).then(() => mp3);
}

async function splitMp3(mp3) {
  const base = mp3.slice(0, -4);
  const pattern = base + '_part%03d.mp3';
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-f', 'segment', '-segment_time', String(C.SPLIT_SEGMENT_S), '-c', 'copy', pattern]);
  const dir = C.DIR;
  const prefix = basename(base) + '_part';
  const files = (await readdir(dir)).filter(f => f.startsWith(prefix) && f.endsWith('.mp3')).sort();
  if (!files.length) throw new Error('split produced no parts');
  return files.map(f => join(dir, f));
}

class Session {
  constructor(userId, tag, receiver, queue, hook) {
    this.id = userId;
    this.tag = tag;
    this.rx = receiver;
    this.q = queue;
    this.hook = hook;
    this.stream = null;
    this.ws = null;
    this.pcm = null;
    this.t0 = 0;
    this.done = false;
    this.timer = null;
  }

  async start() {
    this.pcm = join(C.TMP, uid(this.id) + '.pcm');
    PROTECTED.add(this.pcm);
    this.t0 = Date.now();
    await ensure(C.TMP);
    await ensure(C.DIR);

    this.stream = this.rx.createStream(this.id, {
      mode: 'pcm',
      end: 'manual',
      paddingSilence: true,
    });
    this.bytes = 0;
    this.stream.on('data', d => { this.bytes += d.length; });
    this.ws = createWriteStream(this.pcm, { highWaterMark: 2 << 20 });
    this.stream.pipe(this.ws);

    this.stream.on('error', e => {
      if (!this.done) L.e('stream ' + this.id + ': ' + e.message);
    });
    this.ws.on('error', e => {
      if (!this.done) L.e('write ' + this.id + ': ' + e.message);
    });

    this.timer = setTimeout(() => {
      L.w('max session ' + (this.tag || this.id));
      this.stop().catch(function () {});
    }, C.MAX_SESSION_MS);

    L.i('REC start ' + (this.tag || this.id));
  }

  async stop() {
    if (this.done) return;
    this.done = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const sec = Math.round((Date.now() - this.t0) / 1000);

    try {
      if (this.stream) {
        this.stream.removeAllListeners('error');
        if (this.ws) this.stream.unpipe(this.ws);
        this.stream.destroy();
      }
    } catch (e) {}

    await new Promise(r => {
      if (!this.ws || this.ws.writableEnded || this.ws.destroyed) return r();
      let to = setTimeout(() => { to = null; r(); }, 6000);
      const done = () => { if (to) { clearTimeout(to); to = null; } r(); };
      this.ws.removeAllListeners('error');
      this.ws.once('finish', done);
      this.ws.once('error', done);
      this.ws.once('close', done);
      this.ws.end();
    });

    this.stream = null;
    this.ws = null;

    if (!this.pcm) { PROTECTED.delete(this.pcm); return; }

    if (sec < C.MIN_DURATION_S) {
      await unlink(this.pcm).catch(function () {});
      PROTECTED.delete(this.pcm);
      return;
    }

    const pcmBytes = this.bytes || 0;
    L.i('REC end ' + (this.tag || this.id) + ' (' + fmt(sec) + ', pcm ' + pcmBytes + 'B)');
    if (pcmBytes < 9600) {
      L.w('no audio received from ' + (this.tag || this.id) + ' - nothing to upload (user never spoke, or opus/SSRC failed)');
      await unlink(this.pcm).catch(function () {});
      PROTECTED.delete(this.pcm);
      return;
    }
    const mp3 = join(C.DIR, basename(this.pcm, '.pcm') + '.mp3');
    const pcm = this.pcm;

    await this.q.add(async () => {
      let parts = [];
      try {
        await toMp3(pcm, mp3);
        const st0 = await stat(mp3);
        L.i('MP3 ' + basename(mp3) + ' ' + st0.size + 'B -> webhook');
        if (st0.size <= C.MAX_UPLOAD_BYTES) {
          const st = await this.hook.send(mp3, { userId: this.id, tag: this.tag, sec });
          L.i('UP ' + st + ' ' + basename(mp3));
          await unlink(mp3).catch(function () {});
        } else {
          parts = await splitMp3(mp3);
          L.w('split ' + basename(mp3) + ' -> ' + parts.length + ' parts');
          for (let i = 0; i < parts.length; i++) {
            const st = await this.hook.send(parts[i], { userId: this.id, tag: this.tag, sec, part: (i + 1) + '/' + parts.length });
            L.i('UP ' + st + ' ' + basename(parts[i]));
          }
          await Promise.allSettled([unlink(mp3), ...parts.map(p => unlink(p))]);
          parts = [];
        }
      } catch (e) {
        L.e('up ' + this.id + ': ' + e.message + ' (kept local: ' + basename(mp3) + ')');
      } finally {
        await unlink(pcm).catch(function () {});
        PROTECTED.delete(pcm);
      }
    });
  }
}

class App {
  constructor() {
    this.client = new Client({ checkUpdate: false });
    this.conn = null;
    this.q = new Queue(C.UPLOAD_CONCURRENCY);
    this.hook = new Hook(C.WEBHOOK);
    this.map = new Map();
    this.down = false;
    this.lock = false;
    this.fail = 0;
    this.lastJoin = 0;
    this.started = Date.now();
    this.timers = [];
    this.stats = { joins: 0, records: 0 };
  }

  meVoice() {
    try {
      const g = this.client.guilds.cache.get(C.GUILD);
      const me = g && g.members.cache.get(this.client.user.id);
      return me ? me.voice : null;
    } catch (e) {
      return null;
    }
  }

  async run() {
    this.trap();
    this.client.on('error', e => L.e('client:', e.message));
    this.client.on('warn', m => L.w('client:', m));
    this.client.on('disconnect', () => L.w('gateway disconnect'));
    this.client.on('reconnecting', () => L.i('gateway reconnecting'));

    this.client.once('ready', async () => {
      L.i('ready ' + this.client.user.tag);
      try {
        const st = await this.hook.sendText('VC Recorder started: ' + this.client.user.tag);
        L.i('webhook test OK ' + st);
      } catch (e) {
        const status = e && e.response && e.response.status;
        L.e('webhook test FAILED HTTP ' + (status || '?') + ': ' + e.message + ' - recordings will NOT arrive until CONFIG.WEBHOOK is fixed');
      }
      this.watch();
      await this.join();
      this.timers.push(setInterval(() => { this.keep().catch(e => L.e('keep:', e.message)); }, C.KEEPALIVE_MS));
      this.timers.push(setInterval(() => this.health(), C.HEALTH_MS));
      this.timers.push(setInterval(() => this.cleanTmp(), C.AUTO_CLEAN_TMP_MS));
    });

    L.i('login as user token (len=' + C.TOKEN.length + ', mfa=' + (C.TOKEN.startsWith('mfa.') || C.TOKEN.startsWith('MFA.') ? 'yes' : 'no') + ')');
    for (let attempt = 1; ; attempt++) {
      try {
        await this.client.login(C.TOKEN);
        return;
      } catch (e) {
        const msg = (e && e.message) || String(e);
        if (/invalid token|TOKEN_INVALID|401/i.test(msg)) {
          L.e('login failed: user token is invalid. Re-copy the user token (account password / bot token will not work). If the password was changed or you logged out everywhere, the token has rotated and must be fetched again.');
          process.exit(1);
        }
        if (attempt >= 5) throw e;
        const delay = Math.min(3000 * Math.pow(2, attempt - 1), 30000);
        L.w('login retry ' + attempt + ': ' + msg + ' -> ' + delay + 'ms');
        await sleep(delay);
      }
    }
  }

  watch() {
    this.client.on('voiceStateUpdate', async (o, n) => {
      if (this.down) return;
      try {
        const id = n.id || o.id;
        if (this.client.user && id === this.client.user.id) {
          if (n.channelId !== C.CHANNEL) {
            L.w('left target -> rejoin');
            await sleep(C.REJOIN_BASE_MS);
            await this.join();
          }
          return;
        }

        const was = o.channelId === C.CHANNEL;
        const now = n.channelId === C.CHANNEL;

        if (!was && now) {
          if (n.member && n.member.user && n.member.user.bot) return;
          await this.open(id, (n.member && n.member.user && n.member.user.tag) || id);
        } else if (was && !now) {
          await this.close(id);
        }
      } catch (e) {
        L.e('voiceStateUpdate:', e.message);
      }
    });
  }

  async open(id, tag) {
    if (this.map.has(id) || !this.conn || !this.conn.receiver || this.down) return;
    const s = new Session(id, tag, this.conn.receiver, this.q, this.hook);
    this.map.set(id, s);
    this.stats.records++;
    try {
      await s.start();
    } catch (e) {
      this.map.delete(id);
      if (s.pcm) PROTECTED.delete(s.pcm);
      L.e('open ' + id + ': ' + e.message);
    }
  }

  async close(id) {
    const s = this.map.get(id);
    if (!s) return;
    this.map.delete(id);
    try {
      await s.stop();
    } catch (e) {
      L.e('close ' + id + ': ' + e.message);
    }
  }

  async join() {
    if (this.lock || this.down) return;
    this.lock = true;
    try {
      while (!this.down) {
        const wait = C.JOIN_COOLDOWN_MS - (Date.now() - this.lastJoin);
        if (wait > 0) await sleep(wait);
        if (this.down) break;
        this.lastJoin = Date.now();
        try {
          const g = this.client.guilds.cache.get(C.GUILD);
          if (!g) throw new Error('guild ' + C.GUILD);
          const ch = g.channels.cache.get(C.CHANNEL);
          if (!ch || (ch.type !== 'GUILD_VOICE' && ch.type !== 'GUILD_STAGE_VOICE')) throw new Error('vc ' + C.CHANNEL);

          const v = this.meVoice();
          if (v && v.channelId === C.CHANNEL && this.conn) {
            await this.sync(ch);
            this.fail = 0;
            return;
          }

          if (this.conn) {
            try { this.conn.disconnect(); } catch (e) {}
            this.conn = null;
          }

          const pending = [...this.map.entries()];
          this.map.clear();
          await Promise.allSettled(pending.map(function (pair) { return pair[1].stop(); }));

          this.conn = await this.client.voice.joinChannel(ch, {
            selfMute: true,
            selfDeaf: false,
            selfVideo: false,
          });
          this.stats.joins++;
          L.i('hold ' + ch.name + ' (#' + this.stats.joins + ')');
          this.fail = 0;
          await this.sync(ch);
          return;
        } catch (e) {
          this.fail++;
          const delay = Math.min(C.REJOIN_BASE_MS * Math.pow(2, Math.min(this.fail, 6)), C.REJOIN_MAX_MS);
          L.e('join #' + this.fail + ': ' + e.message + ' -> ' + delay + 'ms');
          await sleep(delay);
        }
      }
    } finally {
      this.lock = false;
    }
  }

  async sync(ch) {
    const present = new Set();
    for (const [id, m] of ch.members) {
      if (this.client.user && id === this.client.user.id) continue;
      if (m.user && m.user.bot) continue;
      present.add(id);
      if (!this.map.has(id)) await this.open(id, (m.user && m.user.tag) || id);
    }
    for (const id of [...this.map.keys()]) {
      if (!present.has(id)) await this.close(id);
    }
  }

  async keep() {
    if (this.down || this.lock) return;
    const v = this.meVoice();
    if (!v || v.channelId !== C.CHANNEL) {
      L.w('keepalive rejoin');
      await this.join();
    }
  }

  health() {
    if (!this.client.user) return;
    const v = this.meVoice();
    const inVc = !!(v && v.channelId === C.CHANNEL);
    const mem = Math.round((totalmem() - freemem()) / 1048576);
    const up = Math.round((Date.now() - this.started) / 1000);
    L.d('health in=' + inVc + ' sess=' + this.map.size + ' q=' + this.q.size + ' mem=' + mem + 'MB up=' + fmt(up) + ' joins=' + this.stats.joins + ' recs=' + this.stats.records + ' fail=' + this.fail);
  }

  async cleanTmp() {
    try {
      const files = await readdir(C.TMP);
      const now = Date.now();
      for (const f of files) {
        if (!f.endsWith('.pcm')) continue;
        const p = join(C.TMP, f);
        if (PROTECTED.has(p)) continue;
        const st = await stat(p).catch(function () { return null; });
        if (st && now - st.mtimeMs > C.AUTO_CLEAN_TMP_MS) {
          await unlink(p).catch(function () {});
          L.d('clean ' + f);
        }
      }
    } catch (e) {}
  }

  trap() {
    const halt = async sig => {
      if (this.down) return;
      this.down = true;
      L.i('halt ' + sig);
      this.timers.forEach(clearInterval);
      const pending = [...this.map.entries()];
      this.map.clear();
      await Promise.allSettled(pending.map(function (pair) { return pair[1].stop(); }));
      try { if (this.conn) this.conn.disconnect(); } catch (e) {}
      const end = Date.now() + C.SHUTDOWN_WAIT_MS;
      while (this.q.size > 0 && Date.now() < end) await sleep(250);
      try { this.client.destroy(); } catch (e) {}
      process.exit(0);
    };
    process.on('SIGINT', () => halt('SIGINT'));
    process.on('SIGTERM', () => halt('SIGTERM'));
    process.on('unhandledRejection', e => L.e('reject:', (e && e.message) || e));
    process.on('uncaughtException', e => {
      L.e('uncaught:', e.message);
    });
  }
}

(async () => {
  try {
    await ensure(C.DIR);
    await ensure(C.TMP);
    await new App().run();
  } catch (e) {
    L.e('fatal:', e.message);
    process.exit(1);
  }
})();
