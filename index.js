'use strict';

const { Client } = require('discord.js-selfbot-v13');
const { createWriteStream, createReadStream, existsSync } = require('fs');
const { mkdir, unlink, stat, readdir } = require('fs/promises');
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
  BITRATE: '192k',
  UPLOAD_CONCURRENCY: 2,
  REJOIN_BASE_MS: 1500,
  REJOIN_MAX_MS: 30000,
  KEEPALIVE_MS: 10000,
  HEALTH_MS: 60000,
  SHUTDOWN_WAIT_MS: 25000,
  MIN_DURATION_S: 2,
  MAX_SESSION_MS: 6 * 60 * 60 * 1000,
  DISK_MIN_MB: 200,
  LOG: process.env.LOG_LEVEL || 'info',
});

const LV = { debug: 0, info: 1, warn: 2, error: 3 };
const lv = LV[C.LOG] ?? 1;
const L = {
  d: (...a) => lv <= 0 && console.debug(`[${t()}] D`, ...a),
  i: (...a) => lv <= 1 && console.info(`[${t()}] I`, ...a),
  w: (...a) => lv <= 2 && console.warn(`[${t()}] W`, ...a),
  e: (...a) => lv <= 3 && console.error(`[${t()}] E`, ...a),
};
const t = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = p => mkdir(p, { recursive: true });
const uid = id => `${id}_${Date.now()}_${process.hrtime.bigint().toString(36)}`;

class Queue {
  constructor(n = C.UPLOAD_CONCURRENCY) {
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
      timeout: 60000,
      maxContentLength: 50 << 20,
      maxBodyLength: 50 << 20,
      maxRedirects: 0,
    });
  }
  async send(file, meta = {}) {
    const form = new FormData();
    const name = basename(file);
    const lines = [
      '**録音完了**',
      meta.tag ? `User: ${meta.tag}` : meta.userId ? `User: <@${meta.userId}>` : null,
      meta.sec != null ? `Duration: ${meta.sec}s` : null,
      `File: \`${name}\`,
    ].filter(Boolean);
    form.append('content', lines.join('\n'));
    form.append('file', createReadStream(file), {
      filename: name,
      contentType: 'audio/mpeg',
    });
    const { status } = await this.http.post(this.url, form, {
      headers: form.getHeaders(),
    });
    return status;
  }
}

function toMp3(pcm, mp3) {
  return new Promise((ok, no) => {
    const p = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        '-i', pcm,
        '-c:a', 'libmp3lame',
        '-b:a', C.BITRATE,
        '-q:a', '0',
        '-compression_level', '0',
        mp3,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let err = '';
    p.stderr.on('data', d => (err += d));
    p.on('close', c => (c === 0 ? ok(mp3) : no(new Error(`ffmpeg ${c}: ${err.slice(-400)}`))));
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
    this.pcm = join(C.TMP, `${uid(this.id)}.pcm`);
    this.t0 = Date.now();
    await dir(C.TMP);
    await dir(C.DIR);

    this.stream = this.rx.createStream(this.id, {
      mode: 'pcm',
      end: 'manual',
      paddingSilence: true,
    });
    this.ws = createWriteStream(this.pcm, { highWaterMark: 1 << 20 });
    this.stream.pipe(this.ws);
    this.stream.on('error', e => {
      if (!this.done) L.e(`stream ${this.id}:`, e.message);
    });

    this.timer = setTimeout(() => {
      L.w(`session timeout ${this.id}`);
      this.stop().catch(() => {});
    }, C.MAX_SESSION_MS);

    L.i(`REC start ${this.tag || this.id}`);
  }

  async stop() {
    if (this.done) return;
    this.done = true;
    if (this.timer) clearTimeout(this.timer);

    const sec = Math.round((Date.now() - this.t0) / 1000);

    try {
      this.stream?.destroy();
    } catch {}

    await new Promise(r => {
      if (!this.ws) return r();
      this.ws.end();
      this.ws.once('finish', r);
      this.ws.once('error', r);
      setTimeout(r, 3000);
    });

    if (sec < C.MIN_DURATION_S) {
      await unlink(this.pcm).catch(() => {});
      return;
    }

    L.i(`REC end ${this.tag || this.id} (${sec}s)`);
    const mp3 = join(C.DIR, `${basename(this.pcm, '.pcm')}.mp3`);

    await this.q.add(async () => {
      try {
        await toMp3(this.pcm, mp3);
        const st = await this.hook.send(mp3, {
          userId: this.id,
          tag: this.tag,
          sec,
        });
        L.i(`UP ${st} ${basename(mp3)}`);
        await Promise.allSettled([unlink(this.pcm), unlink(mp3)]);
      } catch (e) {
        L.e(`up ${this.id}:`, e.message);
      }
    });
  }
}

class App {
  constructor() {
    this.client = new Client({ checkUpdate: false });
    this.conn = null;
    this.q = new Queue();
    this.hook = new Hook(C.WEBHOOK);
    this.map = new Map();
    this.down = false;
    this.lock = false;
    this.fail = 0;
    this.timers = [];
  }

  async run() {
    this.trap();
    this.client.on('error', e => L.e('client:', e.message));
    this.client.on('warn', m => L.w('client:', m));
    this.client.on('disconnect', () => L.w('gateway disconnect'));
    this.client.on('reconnecting', () => L.i('gateway reconnecting'));

    this.client.once('ready', async () => {
      L.i(`ready ${this.client.user.tag}`);
      this.watch();
      await this.join();
      this.timers.push(setInterval(() => this.keep(), C.KEEPALIVE_MS));
      this.timers.push(setInterval(() => this.health(), C.HEALTH_MS));
    });

    await this.client.login(C.TOKEN);
  }

  watch() {
    this.client.on('voiceStateUpdate', async (o, n) => {
      if (this.down) return;
      const id = n.id || o.id;
      const me = id === this.client.user.id;

      if (me) {
        if (n.channelId !== C.CHANNEL) {
          L.w('kicked/moved → rejoin');
          await sleep(C.REJOIN_BASE_MS);
          await this.join();
        }
        return;
      }

      const was = o.channelId === C.CHANNEL;
      const now = n.channelId === C.CHANNEL;

      if (!was && now) {
        if (n.member?.user?.bot) return;
        await this.open(id, n.member?.user?.tag || id);
      } else if (was && !now) {
        await this.close(id);
      }
    });
  }

  async open(id, tag) {
    if (this.map.has(id) || !this.conn?.receiver) return;
    const s = new Session(id, tag, this.conn.receiver, this.q, this.hook);
    this.map.set(id, s);
    await s.start();
  }

  async close(id) {
    const s = this.map.get(id);
    if (!s) return;
    this.map.delete(id);
    await s.stop();
  }

  async join() {
    if (this.lock || this.down) return;
    this.lock = true;

    try {
      const g = this.client.guilds.cache.get(C.GUILD);
      if (!g) throw new Error(`guild ${C.GUILD}`);
      const ch = g.channels.cache.get(C.CHANNEL);
      if (!ch || ch.type !== 'GUILD_VOICE') throw new Error(`vc ${C.CHANNEL}`);

      if (this.client.user.voice?.channelId === C.CHANNEL && this.conn) {
        await this.sync(ch);
        this.fail = 0;
        this.lock = false;
        return;
      }

      if (this.conn) {
        try {
          this.conn.disconnect();
        } catch {}
        this.conn = null;
      }

      for (const [id, s] of this.map) {
        await s.stop();
        this.map.delete(id);
      }

      this.conn = await this.client.voice.joinChannel(ch, {
        selfMute: true,
        selfDeaf: false,
        selfVideo: false,
      });
      L.i(`hold ${ch.name}`);
      this.fail = 0;
      await this.sync(ch);
    } catch (e) {
      this.fail++;
      const delay = Math.min(C.REJOIN_BASE_MS * 2 ** Math.min(this.fail, 5), C.REJOIN_MAX_MS);
      L.e(`join (${this.fail}): ${e.message} → retry ${delay}ms`);
      await sleep(delay);
      this.lock = false;
      if (!this.down) await this.join();
      return;
    }
    this.lock = false;
  }

  async sync(ch) {
    for (const [id, m] of ch.members) {
      if (id === this.client.user.id || m.user?.bot) continue;
      if (!this.map.has(id)) await this.open(id, m.user?.tag || id);
    }
  }

  async keep() {
    if (this.down) return;
    if (this.client.user?.voice?.channelId !== C.CHANNEL) {
      L.w('keepalive rejoin');
      await this.join();
    }
  }

  health() {
    const inVc = this.client.user?.voice?.channelId === C.CHANNEL;
    const mem = Math.round((totalmem() - freemem()) / 1024 / 1024);
    L.d(`health in=${inVc} sess=${this.map.size} q=${this.q.size} mem=${mem}MB fail=${this.fail}`);
  }

  trap() {
    const halt = async sig => {
      if (this.down) return;
      this.down = true;
      L.i(`halt ${sig}`);
      this.timers.forEach(clearInterval);

      for (const [id, s] of this.map) {
        await s.stop();
        this.map.delete(id);
      }
      try {
        this.conn?.disconnect();
      } catch {}

      const end = Date.now() + C.SHUTDOWN_WAIT_MS;
      while (this.q.size > 0 && Date.now() < end) await sleep(200);

      this.client.destroy();
      process.exit(0);
    };
    process.on('SIGINT', () => halt('SIGINT'));
    process.on('SIGTERM', () => halt('SIGTERM'));
    process.on('unhandledRejection', e => L.e('reject:', e?.message || e));
    process.on('uncaughtException', e => {
      L.e('uncaught:', e.message);
      process.exit(1);
    });
  }
}

(async () => {
  try {
    await dir(C.DIR);
    await dir(C.TMP);
    await new App().run();
  } catch (e) {
    L.e('fatal:', e.message);
    process.exit(1);
  }
})();
