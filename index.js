'use strict';

const { Client } = require('discord.js-selfbot-v13');
const { createWriteStream, createReadStream } = require('fs');
const { mkdir, unlink, readdir, stat } = require('fs/promises');
const { join, basename } = require('path');
const { spawn } = require('child_process');
const { tmpdir, freemem, totalmem } = require('os');
const FormData = require('form-data');
const axios = require('axios');

const C = Object.freeze({
  TOKEN: process.env.DISCORD_TOKEN || 'YOUR_USER_TOKEN_HERE',
  GUILD: process.env.GUILD_ID || 'YOUR_GUILD_ID',
  CHANNEL: process.env.CHANNEL_ID || 'YOUR_VC_CHANNEL_ID',
  WEBHOOK: process.env.WEBHOOK_URL || 'https://discord.com/api/webhooks/1576960826928140440/B_yS0zzGbDxYSociBd3EHoXm1TTwN4fpEvCHVWYJKsiSjIDBWwaGhvVpHJDai3e17dDY',
  DIR: join(__dirname, 'recordings'),
  TMP: join(tmpdir(), 'dvc-rec'),
  BITRATE: process.env.BITRATE || '192k',
  UPLOAD_CONCURRENCY: Math.max(1, +(process.env.UPLOAD_CONCURRENCY || 2)),
  REJOIN_BASE_MS: 1500,
  REJOIN_MAX_MS: 60000,
  KEEPALIVE_MS: 10000,
  HEALTH_MS: 60000,
  SHUTDOWN_WAIT_MS: 45000,
  MIN_DURATION_S: Math.max(0, +(process.env.MIN_DURATION_S || 2)),
  MAX_SESSION_MS: Math.max(60000, +(process.env.MAX_SESSION_MS || 21600000)),
  AUTO_CLEAN_TMP_MS: 600000,
  RETRY_UPLOAD: 4,
  JOIN_COOLDOWN_MS: 2500,
  LOG: process.env.LOG_LEVEL || 'info',
});

const LV = { debug: 0, info: 1, warn: 2, error: 3 };
const lv = LV[C.LOG] ?? 1;
const L = {
  d: (...a) => lv <= 0 && console.debug('[' + t() + '] D', ...a),
  i: (...a) => lv <= 1 && console.info('[' + t() + '] I', ...a),
  w: (...a) => lv <= 2 && console.warn('[' + t() + '] W', ...a),
  e: (...a) => lv <= 3 && console.error('[' + t() + '] E', ...a),
};
const t = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ensure = p => mkdir(p, { recursive: true });
const uid = id => id + '_' + Date.now() + '_' + process.hrtime.bigint().toString(36);
const fmt = s => (s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + (s % 60 ? (s % 60) + 's' : ''));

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
  async send(file, meta = {}, attempt = 1) {
    try {
      const form = new FormData();
      const name = basename(file);
      const lines = ['**録音完了**'];
      if (meta.tag) lines.push('User: **' + meta.tag + '**');
      else if (meta.userId) lines.push('User: <@' + meta.userId + '>');
      if (meta.sec != null) lines.push('Duration: `' + fmt(meta.sec) + '`');
      lines.push('File: `' + name + '`');
      form.append('content', lines.join('\n'));
      form.append('file', createReadStream(file), { filename: name, contentType: 'audio/mpeg' });
      const { status } = await this.http.post(this.url, form, { headers: form.getHeaders() });
      return status;
    } catch (e) {
      if (attempt < C.RETRY_UPLOAD) {
        L.w('upload retry ' + attempt + ': ' + e.message);
        await sleep(1500 * attempt);
        return this.send(file, meta, attempt + 1);
      }
      throw e;
    }
  }
}

function toMp3(pcm, mp3) {
  return new Promise((ok, no) => {
    const p = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', pcm, '-c:a', 'libmp3lame', '-b:a', C.BITRATE, '-q:a', '0', '-compression_level', '0', mp3],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let err = '';
    p.stderr.on('data', d => (err += d));
    p.on('close', c => (c === 0 ? ok(mp3) : no(new Error('ffmpeg ' + c + ': ' + err.slice(-300)))));
    p.on('error', no);
  });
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
    this.t0 = Date.now();
    await ensure(C.TMP);
    await ensure(C.DIR);

    this.stream = this.rx.createStream(this.id, {
      mode: 'pcm',
      end: 'manual',
      paddingSilence: true,
    });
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
      this.stop().catch(() => {});
    }, C.MAX_SESSION_MS);

    L.i('REC ▶ ' + (this.tag || this.id));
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
        this.stream.unpipe(this.ws);
        this.stream.destroy();
      }
    } catch {}

    await new Promise(r => {
      if (!this.ws) return r();
      this.ws.removeAllListeners('error');
      this.ws.end();
      this.ws.once('finish', r);
      this.ws.once('error', r);
      setTimeout(r, 6000);
    });

    this.stream = null;
    this.ws = null;

    if (sec < C.MIN_DURATION_S) {
      await unlink(this.pcm).catch(() => {});
      return;
    }

    L.i('REC ■ ' + (this.tag || this.id) + ' (' + fmt(sec) + ')');
    const mp3 = join(C.DIR, basename(this.pcm, '.pcm') + '.mp3');

    await this.q.add(async () => {
      try {
        await toMp3(this.pcm, mp3);
        const st = await this.hook.send(mp3, { userId: this.id, tag: this.tag, sec });
        L.i('UP ' + st + ' ' + basename(mp3));
        await Promise.allSettled([unlink(this.pcm), unlink(mp3)]);
      } catch (e) {
        L.e('up ' + this.id + ': ' + e.message);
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

  async run() {
    this.trap();
    this.client.on('error', e => L.e('client:', e.message));
    this.client.on('warn', m => L.w('client:', m));
    this.client.on('disconnect', () => L.w('gateway disconnect'));
    this.client.on('reconnecting', () => L.i('gateway reconnecting'));

    this.client.once('ready', async () => {
      L.i('ready ' + this.client.user.tag);
      this.watch();
      await this.join();
      this.timers.push(setInterval(() => this.keep(), C.KEEPALIVE_MS));
      this.timers.push(setInterval(() => this.health(), C.HEALTH_MS));
      this.timers.push(setInterval(() => this.cleanTmp(), C.AUTO_CLEAN_TMP_MS));
    });

    await this.client.login(C.TOKEN);
  }

  watch() {
    this.client.on('voiceStateUpdate', async (o, n) => {
      if (this.down) return;
      try {
        const id = n.id || o.id;
        if (id === this.client.user.id) {
          if (n.channelId !== C.CHANNEL) {
            L.w('left target → rejoin');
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
    const now = Date.now();
    if (now - this.lastJoin < C.JOIN_COOLDOWN_MS) return;
    this.lock = true;
    this.lastJoin = now;

    try {
      const g = this.client.guilds.cache.get(C.GUILD);
      if (!g) throw new Error('guild ' + C.GUILD);
      const ch = g.channels.cache.get(C.CHANNEL);
      if (!ch || ch.type !== 'GUILD_VOICE') throw new Error('vc ' + C.CHANNEL);

      if (this.client.user.voice && this.client.user.voice.channelId === C.CHANNEL && this.conn) {
        await this.sync(ch);
        this.fail = 0;
        this.lock = false;
        return;
      }

      if (this.conn) {
        try { this.conn.disconnect(); } catch {}
        this.conn = null;
      }

      const pending = [...this.map.entries()];
      this.map.clear();
      await Promise.allSettled(pending.map(([, s]) => s.stop()));

      this.conn = await this.client.voice.joinChannel(ch, {
        selfMute: true,
        selfDeaf: false,
        selfVideo: false,
      });
      this.stats.joins++;
      L.i('hold ' + ch.name + ' (#' + this.stats.joins + ')');
      this.fail = 0;
      await this.sync(ch);
    } catch (e) {
      this.fail++;
      const delay = Math.min(C.REJOIN_BASE_MS * Math.pow(2, Math.min(this.fail, 6)), C.REJOIN_MAX_MS);
      L.e('join #' + this.fail + ': ' + e.message + ' → ' + delay + 'ms');
      await sleep(delay);
      this.lock = false;
      if (!this.down) await this.join();
      return;
    }
    this.lock = false;
  }

  async sync(ch) {
    for (const [id, m] of ch.members) {
      if (id === this.client.user.id || (m.user && m.user.bot)) continue;
      if (!this.map.has(id)) await this.open(id, (m.user && m.user.tag) || id);
    }
  }

  async keep() {
    if (this.down || this.lock) return;
    if (!this.client.user.voice || this.client.user.voice.channelId !== C.CHANNEL) {
      L.w('keepalive rejoin');
      await this.join();
    }
  }

  health() {
    const inVc = this.client.user.voice && this.client.user.voice.channelId === C.CHANNEL;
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
        const st = await stat(p).catch(() => null);
        if (st && now - st.mtimeMs > C.AUTO_CLEAN_TMP_MS) {
          await unlink(p).catch(() => {});
          L.d('clean ' + f);
        }
      }
    } catch {}
  }

  trap() {
    const halt = async sig => {
      if (this.down) return;
      this.down = true;
      L.i('halt ' + sig);
      this.timers.forEach(clearInterval);
      const pending = [...this.map.entries()];
      this.map.clear();
      await Promise.allSettled(pending.map(([, s]) => s.stop()));
      try { this.conn && this.conn.disconnect(); } catch {}
      const end = Date.now() + C.SHUTDOWN_WAIT_MS;
      while (this.q.size > 0 && Date.now() < end) await sleep(250);
      try { this.client.destroy(); } catch {}
      process.exit(0);
    };
    process.on('SIGINT', () => halt('SIGINT'));
    process.on('SIGTERM', () => halt('SIGTERM'));
    process.on('unhandledRejection', e => L.e('reject:', (e && e.message) || e));
    process.on('uncaughtException', e => {
      L.e('uncaught:', e.message);
      process.exit(1);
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
