'use strict';

const { createWriteStream, createReadStream, readFileSync, writeFileSync, chmodSync } = require('fs');
const { mkdir, unlink, readdir, stat, open } = require('fs/promises');
const { join, basename } = require('path');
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

const cleanToken = raw => {
  if (!raw) return '';
  let v = String(raw).replace(/^\uFEFF/, '').trim();
  v = v.replace(/^authorization\s*:\s*/i, '');
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) || (v.startsWith('`') && v.endsWith('`'))) v = v.slice(1, -1);
  v = v.replace(/^(Bot|Bearer)\s+/i, '').replace(/\s+/g, '');
  return v;
};
const tokenShape = token => {
  if (/^mfa\.[\w-]+$/i.test(token)) return 'mfa';
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return 'standard';
  return 'unknown';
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



const BACKUP_FILE = join(__dirname, 'config-backup.json');

function cleanAccount(a) {
  if (!a || typeof a !== 'object') return null;
  let webhook = String(a.WEBHOOK || '').trim();
  if ((webhook.startsWith('"') && webhook.endsWith('"')) || (webhook.startsWith("'") && webhook.endsWith("'"))) webhook = webhook.slice(1, -1).trim();
  return {
    token: cleanToken(a.TOKEN),
    guild: idFrom(a.GUILD, true),
    channel: idFrom(a.CHANNEL, false),
    webhook,
  };
}

const TOKEN_FILE = join(__dirname, 'token.txt');
const CONFIG_FILE = join(__dirname, 'config.txt');

function readSecretFile(p) {
  try {
    const text = readFileSync(p, 'utf8');
    try { chmodSync(p, 0o600); } catch (e) {}
    return text;
  } catch (e) {
    return null;
  }
}

function parseConfigTxt(text) {
  const base = {};
  let tokenIgnored = false;
  let sectionIgnored = false;
  let inSection = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\[\d+\]$/.test(line)) {
      inSection = true;
      sectionIgnored = true;
      continue;
    }
    if (inSection) continue;
    const kv = line.match(/^([A-Za-z_]+)\s*=\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toUpperCase();
    const value = kv[2].split(' #')[0].trim();
    if (key === 'TOKEN') {
      if (value) tokenIgnored = true;
      continue;
    }
    if (key === 'GUILD' || key === 'CHANNEL' || key === 'WEBHOOK' || key === 'LOG_LEVEL' || key === 'MIN_DURATION_S' || key === 'MAX_SESSION_MS' || key === 'UPLOAD_CONCURRENCY') base[key] = value;
  }
  return { base, tokenIgnored, sectionIgnored };
}

function parseTokenTxt(text) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.split(' #')[0].trim();
    const kv = line.match(/^token\s*=\s*(.*)$/i);
    if (kv) line = kv[1].trim();
    if (line) out.push(line);
  }
  return out;
}

const FILE_CFG = (() => {
  const text = readSecretFile(CONFIG_FILE);
  if (text == null) return { base: {} };
  const parsed = parseConfigTxt(text);
  console.info('loaded config.txt');
  if (parsed.tokenIgnored) console.warn('TOKEN in config.txt is ignored: tokens belong in token.txt (one per line)');
  if (parsed.sectionIgnored) console.warn('[N] sections in config.txt are ignored: one shared config applies to every token in token.txt');
  return parsed;
})();

const FILE_TOKENS = (() => {
  const text = readSecretFile(TOKEN_FILE);
  if (text == null) return [];
  const tokens = parseTokenTxt(text);
  if (tokens.length) console.info('loaded token.txt (' + tokens.length + ' token(s))');
  return tokens;
})();

const SETTINGS = {
  LOG_LEVEL: FILE_CFG.base.LOG_LEVEL || 'info',
  MIN_DURATION_S: FILE_CFG.base.MIN_DURATION_S || undefined,
  MAX_SESSION_MS: FILE_CFG.base.MAX_SESSION_MS || undefined,
  UPLOAD_CONCURRENCY: FILE_CFG.base.UPLOAD_CONCURRENCY || undefined,
};

const C = Object.freeze({
  DIR: join(__dirname, 'recordings'),
  TMP: join(tmpdir(), 'dvc-rec'),
  UPLOAD_CONCURRENCY: clampInt(SETTINGS.UPLOAD_CONCURRENCY, 2, 1, 8),
  REJOIN_BASE_MS: 1500,
  REJOIN_MAX_MS: 60000,
  KEEPALIVE_MS: 10000,
  HEALTH_MS: 60000,
  SHUTDOWN_WAIT_MS: 45000,
  MIN_DURATION_S: clampInt(SETTINGS.MIN_DURATION_S, 2, 0, 3600),
  MAX_SESSION_MS: clampInt(SETTINGS.MAX_SESSION_MS, 300000, 60000, 86400000),
  AUTO_CLEAN_TMP_MS: 600000,
  RETRY_UPLOAD: 4,
  JOIN_COOLDOWN_MS: 2500,
  MAX_UPLOAD_BYTES: 24 << 20,
  LOG: String(SETTINGS.LOG_LEVEL || 'info').toLowerCase(),
});

function collectAccounts() {
  const out = [];
  const base = cleanAccount(FILE_CFG.base) || { token: '', guild: '', channel: '', webhook: '' };
  for (const raw of FILE_TOKENS) {
    const token = cleanToken(raw);
    if (!token) continue;
    out.push({ token, guild: base.guild || '', channel: base.channel || '', webhook: base.webhook || '' });
  }
  return out;
}

function resolveAccounts() {
  const src = collectAccounts();
  const seen = new Set();
  const out = [];
  for (const c of src) {
    if (c.token && seen.has(c.token)) {
      console.warn('duplicate token skipped: the same token is listed more than once (config.txt / token.txt)');
      continue;
    }
    if (c.token) seen.add(c.token);
    c.label = 'acc' + (out.length + 1);
    out.push(c);
  }
  return out;
}

function loadBackupAccounts() {
  try {
    const raw = JSON.parse(readFileSync(BACKUP_FILE, 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.accounts) ? raw.accounts : (raw && raw.TOKEN ? [raw] : []));
    const out = [];
    for (const a of list) {
      const c = cleanAccount(a);
      if (c && (c.token || c.guild || c.channel || c.webhook)) out.push(c);
    }
    return out.length ? out : null;
  } catch (e) {
    return null;
  }
}

function saveBackupAccounts(accounts) {
  try {
    const out = accounts.map(a => ({ TOKEN: a.token, GUILD: a.guild, CHANNEL: a.channel, WEBHOOK: a.webhook }));
    writeFileSync(BACKUP_FILE, JSON.stringify({ accounts: out }), { mode: 0o600 });
    try { chmodSync(BACKUP_FILE, 0o600); } catch (e) {}
    return true;
  } catch (e) {
    return false;
  }
}

function resolveAccountsWithRestore() {
  let accounts = resolveAccounts();
  if (!accounts.some(a => a.token)) {
    const bak = loadBackupAccounts();
    if (bak) {
      const seen = new Set();
      accounts = [];
      for (const c of bak) {
        if (c.token && seen.has(c.token)) continue;
        if (c.token) seen.add(c.token);
        c.label = 'acc' + (accounts.length + 1);
        accounts.push(c);
      }
      if (accounts.some(a => a.token)) {
        console.info('CONFIG restored from local backup config-backup.json (' + accounts.length + ' account(s)) - no refill needed after index.js replacement');
      }
    }
  }
  return accounts;
}

function validateAccounts(accounts) {
  if (!accounts.length || !accounts.some(a => a.token || a.guild || a.channel || a.webhook)) {
    console.error('no accounts found: write tokens in token.txt (one per line) and GUILD/CHANNEL/WEBHOOK in config.txt, next to index.js (no local backup config-backup.json was found to restore from)');
    process.exit(1);
  }
  for (const a of accounts) {
    const missing = [];
    if (!a.token) missing.push('TOKEN');
    if (!a.guild) missing.push('GUILD');
    if (!a.channel) missing.push('CHANNEL');
    if (!a.webhook) missing.push('WEBHOOK');
    if (missing.length) {
      console.error('account ' + a.label + ' is incomplete: ' + missing.join(', ') + ' - fill them in and restart');
      process.exit(1);
    }
    if (!/^https:\/\/discord\.com\/api\/webhooks\//.test(a.webhook)) {
      console.error('account ' + a.label + ': WEBHOOK is not a Discord webhook URL');
      process.exit(1);
    }
    if (!/^\d{17,20}$/.test(a.guild) || !/^\d{17,20}$/.test(a.channel)) {
      console.error('account ' + a.label + ': GUILD / CHANNEL must be 17-20 digit IDs (a channel URL is also accepted)');
      process.exit(1);
    }
    if (a.token.length < 24 || /YOUR_|example|password/i.test(a.token)) {
      console.error('account ' + a.label + ': TOKEN does not look like a user token (too short or placeholder). Set the real user token, not a bot token or password.');
      process.exit(1);
    }
    if (tokenShape(a.token) === 'unknown') {
      console.warn('account ' + a.label + ': token format is unusual (not the standard 3-part or mfa. shape) - login will still be attempted, but if it fails, re-copy the token exactly');
    }
  }
  if (accounts.length > 8) {
    console.warn(accounts.length + ' accounts configured: each account runs a full client - on a small host (Katabump free = 308MB RAM) this can run out of memory');
  }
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
const makeLog = ref => ({
  d: (...a) => L.d('[' + ref.v + ']', ...a),
  i: (...a) => L.i('[' + ref.v + ']', ...a),
  w: (...a) => L.w('[' + ref.v + ']', ...a),
  e: (...a) => L.e('[' + ref.v + ']', ...a),
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ensure = p => mkdir(p, { recursive: true });
const uid = id => id + '_' + Date.now() + '_' + process.hrtime.bigint().toString(36);
const fmt = s => (s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + (s % 60 ? (s % 60) + 's' : ''));
const PROTECTED = new Set();
let lastCleanAt = 0;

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
      let knownLength;
      try { knownLength = (await stat(file)).size; } catch (e) {}
      form.append('file', createReadStream(file), { filename: name, contentType: name.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg', knownLength });
      const res = await this.http.post(this.url, form, { headers: form.getHeaders() });
      return res.status;
    } catch (e) {
      const status = e && e.response && e.response.status;
      const body = e && e.response && e.response.data ? String(typeof e.response.data === 'string' ? e.response.data : JSON.stringify(e.response.data)).slice(0, 200) : '';
      const detail = 'webhook HTTP ' + (status || '?') + (body ? ' ' + body : '') + ': ' + e.message;
      if (status === 404) {
        e.message = detail + ' (webhook deleted or wrong URL - reissue it and fix the WEBHOOK in config.txt)';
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

function wavHeader(dataBytes) {
  const b = Buffer.alloc(44);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + dataBytes, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24000, 24);
  b.writeUInt32LE(48000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(dataBytes, 40);
  return b;
}

async function convertPcmToWav(pcm, base, segLimit) {
  segLimit = segLimit || (C.MAX_UPLOAD_BYTES - 44);
  segLimit -= segLimit % 2;
  const files = [];
  let fh = null;
  let cur = null;
  let curBytes = 0;
  let idx = 0;
  const openSeg = async () => {
    idx++;
    cur = base + '_part' + String(idx).padStart(3, '0') + '.wav';
    fh = await open(cur, 'w+', 0o600);
    await fh.write(wavHeader(0), 0, 44, 0);
    curBytes = 0;
    files.push(cur);
  };
  const closeSeg = async () => {
    if (!fh) return;
    await fh.write(wavHeader(curBytes), 0, 44, 0);
    await fh.close();
    fh = null;
  };
  const writeOut = async (buf, len) => {
    let off = 0;
    while (off < len) {
      if (!fh) await openSeg();
      const n = Math.min(segLimit - curBytes, len - off);
      await fh.write(buf, off, n, 44 + curBytes);
      curBytes += n;
      off += n;
      if (curBytes >= segLimit) await closeSeg();
    }
  };
  const CH = 4 << 20;
  const inBuf = Buffer.alloc(CH + 8);
  const in16 = new Int16Array(inBuf.buffer, inBuf.byteOffset, (CH + 8) >> 1);
  const outBuf = Buffer.alloc((CH >> 2) + 2);
  const out16 = new Int16Array(outBuf.buffer, outBuf.byteOffset, ((CH >> 2) + 2) >> 1);
  let produced = false;
  const fin = await open(pcm, 'r');
  try {
    let carry = 0;
    for (;;) {
      const { bytesRead } = await fin.read(inBuf, carry, CH - carry, null);
      const total = carry + bytesRead;
      const usable = total - (total % 8);
      if (usable > 0) {
        const frames = usable >> 3;
        for (let f = 0, j = 0; f < frames; f++, j += 4) {
          out16[f] = ((in16[j] + in16[j + 1] + in16[j + 2] + in16[j + 3]) / 4) | 0;
        }
        produced = true;
        await writeOut(outBuf, frames * 2);
      }
      if (bytesRead === 0) break;
      carry = total - usable;
      if (carry > 0) inBuf.copyWithin(0, usable, total);
    }
  } catch (e) {
    if (fh) { try { await fh.close(); } catch (err) {} fh = null; }
    throw e;
  } finally {
    try { await fin.close(); } catch (e) {}
  }
  await closeSeg();
  if (!produced) throw new Error('wav conversion produced no files');
  return files;
}

class Session {
  constructor(userId, tag, receiver, queue, hook, userObj, log) {
    this.id = userId;
    this.tag = tag;
    this.userObj = userObj || null;
    this.rx = receiver;
    this.q = queue;
    this.hook = hook;
    this.log = log || L;
    this.stream = null;
    this.ws = null;
    this.pcm = null;
    this.t0 = 0;
    this.done = false;
    this.timer = null;
    this.bytes = 0;
    this.spoke = false;
    this.wsError = false;
    this.onTimeout = null;
  }

  async start() {
    if (!this.pcm) this.pcm = join(C.TMP, uid(this.id) + '.pcm');
    PROTECTED.add(this.pcm);
    this.t0 = Date.now();
    await ensure(C.TMP);
    await ensure(C.DIR);

    this.stream = this.rx.createStream(this.userObj || this.id, {
      mode: 'pcm',
      end: 'manual',
      paddingSilence: true,
    });
    this.bytes = 0;
    this.wsError = false;
    this.stream.on('data', d => { this.bytes += d.length; });
    this.ws = createWriteStream(this.pcm, { highWaterMark: 2 << 20, mode: 0o600 });
    this.stream.pipe(this.ws);

    this.stream.on('error', e => {
      if (!this.done) this.log.e('stream ' + this.id + ': ' + e.message);
    });
    this.ws.on('error', e => {
      this.wsError = true;
      if (!this.done) this.log.e('write ' + this.id + ': ' + e.message);
    });

    this.timer = setTimeout(() => {
      this.log.w('max session ' + (this.tag || this.id));
      if (this.onTimeout) this.onTimeout().catch(function () {});
      else this.stop().catch(function () {});
    }, C.MAX_SESSION_MS);

    this.log.i('REC start ' + (this.tag || this.id));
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
      const ph = this.rx && this.rx.packets;
      const info = ph && ph.streams && ph.streams.get(this.id);
      if (info && info.stream) { try { info.stream.push(null); } catch (e) {} }
    } catch (e) {}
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

    if (this.wsError) {
      this.log.e('recording file write failed for ' + (this.tag || this.id) + ' - upload skipped (disk full?)');
      await unlink(this.pcm).catch(function () {});
      PROTECTED.delete(this.pcm);
      return;
    }

    const pcmBytes = this.bytes || 0;
    this.log.i('REC end ' + (this.tag || this.id) + ' (' + fmt(sec) + ', pcm ' + pcmBytes + 'B, spoke=' + (this.spoke ? 'yes' : 'no') + ')');
    if (pcmBytes < 9600) {
      this.log.w(this.spoke
        ? 'speaking was detected but NO audio packets arrived from ' + (this.tag || this.id) + ' - decode/SSRC problem, nothing to upload'
        : 'no audio received from ' + (this.tag || this.id) + ' - user did not speak while the recorder was in the VC, nothing to upload');
      await unlink(this.pcm).catch(function () {});
      PROTECTED.delete(this.pcm);
      return;
    }
    const base = join(C.DIR, basename(this.pcm, '.pcm'));
    const pcm = this.pcm;
    const log = this.log;
    const hook = this.hook;
    const id = this.id;
    const tag = this.tag;

    await this.q.add(async () => {
      let files = [];
      try {
        files = await convertPcmToWav(pcm, base);
        for (let i = 0; i < files.length; i++) {
          const st = await hook.send(files[i], { userId: id, tag, sec, part: files.length > 1 ? (i + 1) + '/' + files.length : null });
          log.i('UP ' + st + ' ' + basename(files[i]));
        }
        await Promise.allSettled(files.map(p => unlink(p)));
        files = [];
      } catch (e) {
        log.e('up ' + id + ': ' + e.message + ' (kept local: ' + files.map(f => basename(f)).join(', ') + ')');
      } finally {
        await unlink(pcm).catch(function () {});
        PROTECTED.delete(pcm);
      }
    });
  }
}

class App {
  constructor(acct, opts) {
    this.acct = acct;
    this.labelRef = { v: acct.label };
    this.log = makeLog(this.labelRef);
    this.client = new Client({ checkUpdate: false });
    this.conn = null;
    this.q = new Queue(C.UPLOAD_CONCURRENCY);
    this.hook = new Hook(acct.webhook);
    this.map = new Map();
    this.down = false;
    this.lock = false;
    this.fail = 0;
    this.lastJoin = 0;
    this.started = Date.now();
    this.timers = [];
    this.stats = { joins: 0, records: 0 };
    this.expectSelfLeaveUntil = 0;
    this.badCycles = 0;
    this.badKeep = 0;
    this.skipRejoinUntil = 0;
    this.joinedAt = 0;
    this.reconnectSince = 0;
    this.cleaner = !!(opts && opts.cleaner);
    this.dead = false;
  }

  meVoice() {
    try {
      const g = this.client.guilds.cache.get(this.acct.guild);
      const me = g && g.members.cache.get(this.client.user.id);
      return me ? me.voice : null;
    } catch (e) {
      return null;
    }
  }

  async run() {
    this.client.on('error', e => this.log.e('client:', e.message));
    this.client.on('warn', m => this.log.w('client:', m));
    this.client.on('disconnect', () => this.log.w('gateway disconnect'));
    this.client.on('reconnecting', () => this.log.i('gateway reconnecting'));

    this.client.once('ready', async () => {
      this.labelRef.v = this.client.user.tag;
      this.log.i('ready ' + this.client.user.tag);
      try {
        const st = await this.hook.sendText('VC Recorder started: ' + this.client.user.tag);
        this.log.i('webhook test OK ' + st);
      } catch (e) {
        const status = e && e.response && e.response.status;
        this.log.e('webhook test FAILED HTTP ' + (status || '?') + ': ' + e.message + ' - recordings will NOT arrive until this account\'s WEBHOOK is fixed');
      }
      this.watch();
      this.cleanTmp().catch(function () {});
      this.timers.push(setInterval(() => { this.keep().catch(e => this.log.e('keep:', e.message)); }, C.KEEPALIVE_MS));
      this.timers.push(setInterval(() => this.health(), C.HEALTH_MS));
      this.timers.push(setInterval(() => this.cleanTmp(), C.AUTO_CLEAN_TMP_MS));
      this.join().catch(e => this.log.e('join:', e.message));
    });

    this.log.i('login as user token (len=' + this.acct.token.length + ', mfa=' + (this.acct.token.startsWith('mfa.') || this.acct.token.startsWith('MFA.') ? 'yes' : 'no') + ')');
    for (let attempt = 1; ; attempt++) {
      try {
        await this.client.login(this.acct.token);
        return;
      } catch (e) {
        const msg = (e && e.message) || String(e);
        if (/invalid token|TOKEN_INVALID|401/i.test(msg)) {
          this.log.e('login failed: user token is invalid for this account - it stays offline, other accounts keep running. Re-copy the user token (account password / bot token will not work). If the password was changed or you logged out everywhere, the token has rotated and must be fetched again.');
          this.dead = true;
          return;
        }
        if (attempt >= 5) {
          this.log.e('login failed after 5 attempts: ' + msg + ' - this account stays offline, other accounts keep running');
          this.dead = true;
          return;
        }
        const delay = Math.min(3000 * Math.pow(2, attempt - 1), 30000);
        this.log.w('login retry ' + attempt + ': ' + msg + ' -> ' + delay + 'ms');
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
          if (n.channelId !== this.acct.channel) {
            if (Date.now() < this.expectSelfLeaveUntil) return;
            this.log.w('left target -> rejoin');
            await sleep(C.REJOIN_BASE_MS);
            await this.join();
          }
          return;
        }

        const was = o.channelId === this.acct.channel;
        const now = n.channelId === this.acct.channel;

        if (!was && now) {
          if (n.member && n.member.user && n.member.user.bot) return;
          await this.open(id, (n.member && n.member.user && n.member.user.tag) || id, n.member && n.member.user);
        } else if (was && !now) {
          await this.close(id);
        }
      } catch (e) {
        this.log.e('voiceStateUpdate:', e.message);
      }
    });
  }

  async open(id, tag, userObj) {
    if (this.map.has(id) || !this.conn || !this.conn.receiver || this.conn.status !== 0 || this.down) return;
    const s = new Session(id, tag, this.conn.receiver, this.q, this.hook, userObj, this.log);
    s.onTimeout = async () => {
      await this.close(id);
      try {
        const g = this.client.guilds.cache.get(this.acct.guild);
        const ch = g && g.channels.cache.get(this.acct.channel);
        const m = ch && ch.members && ch.members.get(id);
        if (m && !(m.user && m.user.bot)) await this.open(id, tag, m.user);
      } catch (e) {}
    };
    this.map.set(id, s);
    this.stats.records++;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await s.start();
        return;
      } catch (e) {
        if (attempt === 1 && /VOICE_USER_MISSING|user/i.test(e.message || '')) {
          await this.client.users.fetch(id).catch(() => null);
          continue;
        }
        this.map.delete(id);
        if (s.pcm) PROTECTED.delete(s.pcm);
        this.log.e('open ' + id + ': ' + e.message);
        return;
      }
    }
  }

  async close(id) {
    const s = this.map.get(id);
    if (!s) return;
    this.map.delete(id);
    try {
      await s.stop();
    } catch (e) {
      this.log.e('close ' + id + ': ' + e.message);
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
          const g = this.client.guilds.cache.get(this.acct.guild);
          if (!g) throw new Error('guild ' + this.acct.guild);
          const ch = g.channels.cache.get(this.acct.channel);
          if (!ch || (ch.type !== 'GUILD_VOICE' && ch.type !== 'GUILD_STAGE_VOICE')) throw new Error('vc ' + this.acct.channel);

          const v = this.meVoice();
          if (v && v.channelId === this.acct.channel && this.conn && this.conn.status === 0) {
            this.log.i('join skip: already connected');
            await this.sync(ch);
            this.fail = 0;
            this.badKeep = 0;
            return;
          }
          if (this.conn && this.conn.status !== 4) {
            const st0 = this.conn.status;
            this.log.w('join wait: conn status=' + st0 + ' (mid-transition), waiting up to 20s to settle');
            let settled = false;
            for (let i = 0; i < 40; i++) {
              await sleep(500);
              if (!this.conn || this.conn.status === 4) { settled = true; break; }
              if (this.conn.status === 0) break;
            }
            if (this.conn && this.conn.status === 0) {
              this.log.i('join wait: settled connected');
              await this.sync(ch);
              this.fail = 0;
              this.badKeep = 0;
              return;
            }
            if (!settled) this.log.w('join wait: still status=' + (this.conn ? this.conn.status : 'null') + ' after 20s - forcing replace');
            else this.log.w('join wait: settled disconnected (was ' + st0 + ') - replacing');
          }

          if (this.conn) {
            this.expectSelfLeaveUntil = Date.now() + 10000;
            try { this.conn.disconnect(); } catch (e) {}
            this.conn = null;
          }

          let conn;
          try {
            conn = await Promise.race([
              this.client.voice.joinChannel(ch, {
                selfMute: true,
                selfDeaf: false,
                selfVideo: false,
              }),
              sleep(25000).then(() => { throw new Error('joinChannel timeout 25s'); }),
            ]);
          } catch (e) {
            if (/timeout 25s/.test(e.message)) {
              this.log.e('joinChannel timed out (voice WS/UDP never became ready) - forcing disconnect and retry');
              try { const mc = this.client.voice && this.client.voice.connection; if (mc) mc.disconnect(); } catch (err) {}
              this.conn = null;
            }
            throw e;
          }
          this.conn = conn;
          conn.on('disconnect', () => {
            this.log.w('voice connection disconnected');
            if (this.conn === conn) this.conn = null;
          });
          conn.on('error', e => {
            this.log.e('voice connection error: ' + ((e && e.message) || e));
          });
          conn.on('failed', e => {
            this.log.e('voice connection failed: ' + ((e && e.message) || e));
            if (this.conn === conn) this.conn = null;
          });
          conn.on('reconnecting', () => {
            this.log.w('voice connection reconnecting (library auto-reconnect)');
          });
          conn.on('authenticated', () => {
            this.log.i('voice authenticated');
          });
          conn.once('ready', () => {
            this.log.i('voice ready');
          });
          conn.on('speaking', (user, speaking) => {
            if (!speaking) return;
            if (user && user.id) {
              const s = this.map.get(user.id);
              if (s) s.spoke = true;
            }
            this.log.i('speaking ' + (user ? (user.tag || user.id) : '(uncached user)'));
          });
          this.stats.joins++;
          this.joinedAt = Date.now();
          this.badKeep = 0;
          this.badCycles = 0;
          this.log.i('hold ' + ch.name + ' (#' + this.stats.joins + ')');
          this.fail = 0;
          const stale = [...this.map.values()];
          if (stale.length) {
            this.map.clear();
            Promise.allSettled(stale.map(function (s) { return s.stop(); })).catch(function () {});
          }
          await this.sync(ch);
          return;
        } catch (e) {
          this.fail++;
          const delay = Math.min(C.REJOIN_BASE_MS * Math.pow(2, Math.min(this.fail, 6)), C.REJOIN_MAX_MS);
          this.log.e('join #' + this.fail + ': ' + e.message + ' -> ' + delay + 'ms');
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
      const existing = this.map.get(id);
      if (existing && existing.done) await this.close(id);
      if (!this.map.has(id)) await this.open(id, (m.user && m.user.tag) || id, m.user);
    }
    for (const id of [...this.map.keys()]) {
      if (!present.has(id)) await this.close(id);
    }
  }

  async keep() {
    if (this.down || this.lock || this.dead) return;
    if (this.joinedAt && Date.now() - this.joinedAt < 30000) return;
    if (this.conn && this.conn.status === 3) {
      if (!this.reconnectSince) this.reconnectSince = Date.now();
      else if (Date.now() - this.reconnectSince > 90000) {
        this.log.w('conn stuck reconnecting -> force rejoin');
        this.reconnectSince = 0;
        this.expectSelfLeaveUntil = Date.now() + 10000;
        try { this.conn.disconnect(); } catch (e) {}
        this.conn = null;
        await this.join();
        return;
      }
    } else {
      this.reconnectSince = 0;
    }
    if (this.skipRejoinUntil && Date.now() < this.skipRejoinUntil) return;
    const v = this.meVoice();
    const inChan = !!(v && v.channelId === this.acct.channel);
    const connDead = !this.conn || this.conn.status === 4;
    if (inChan && !connDead) {
      this.badKeep = 0;
      this.badCycles = 0;
      if (this.conn.status === 0) {
        try {
          const g = this.client.guilds.cache.get(this.acct.guild);
          const ch = g && g.channels.cache.get(this.acct.channel);
          if (ch) await this.sync(ch);
        } catch (e) {}
      }
      return;
    }
    this.badKeep = (this.badKeep || 0) + 1;
    this.log.w('keepalive bad check #' + this.badKeep + ' (voice=' + (v ? v.channelId : 'null') + ', conn=' + (this.conn ? this.conn.status : 'null') + ')');
    if (this.badKeep < 2) return;
    this.badKeep = 0;
    this.badCycles = (this.badCycles || 0) + 1;
    if (this.badCycles >= 5) {
      this.badCycles = 0;
      this.skipRejoinUntil = Date.now() + 60000;
      this.log.w('voice leg failing: 5 rejoin cycles dead (gateway in-channel, voice conn DISCONNECTED) - backing off 60s; if this repeats, Katabump->Discord voice UDP is blocked, code cannot fix that');
      return;
    }
    this.log.w('keepalive rejoin');
    await this.join();
  }

  health() {
    if (!this.client.user) return;
    const v = this.meVoice();
    const inVc = !!(v && v.channelId === this.acct.channel);
    const mem = Math.round((totalmem() - freemem()) / 1048576);
    const up = Math.round((Date.now() - this.started) / 1000);
    this.log.d('health in=' + inVc + ' sess=' + this.map.size + ' q=' + this.q.size + ' mem=' + mem + 'MB up=' + fmt(up) + ' joins=' + this.stats.joins + ' recs=' + this.stats.records + ' fail=' + this.fail);
  }

  async cleanTmp() {
    const now0 = Date.now();
    if (now0 - lastCleanAt < C.AUTO_CLEAN_TMP_MS - 5000) return;
    lastCleanAt = now0;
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
    try {
      const files = await readdir(C.DIR);
      const now = Date.now();
      let bytes = 0;
      let count = 0;
      for (const f of files) {
        if (!f.endsWith('.wav')) continue;
        const p = join(C.DIR, f);
        const st = await stat(p).catch(function () { return null; });
        if (!st) continue;
        if (now - st.mtimeMs > 7 * 86400000) {
          await unlink(p).catch(function () {});
          L.w('clean: deleted failed-upload wav older than 7 days: ' + f);
          continue;
        }
        bytes += st.size;
        count++;
      }
      if (bytes > 300 << 20) {
        L.w('recordings dir holds ' + count + ' failed-upload wav files (' + Math.round(bytes / 1048576) + 'MB) - download or delete them before the disk fills');
      }
    } catch (e) {}
  }

  async shutdown() {
    if (this.down) return;
    this.down = true;
    this.timers.forEach(clearInterval);
    const pending = [...this.map.values()];
    this.map.clear();
    await Promise.allSettled(pending.map(function (s) { return s.stop(); }));
    try { if (this.conn) this.conn.disconnect(); } catch (e) {}
    const end = Date.now() + C.SHUTDOWN_WAIT_MS;
    while (this.q.size > 0 && Date.now() < end) await sleep(250);
    try { this.client.destroy(); } catch (e) {}
  }
}

function trapAll(apps) {
  let done = false;
  const halt = async sig => {
    if (done) return;
    done = true;
    L.i('halt ' + sig);
    await Promise.allSettled(apps.map(a => a.shutdown()));
    process.exit(0);
  };
  process.on('SIGINT', () => halt('SIGINT'));
  process.on('SIGTERM', () => halt('SIGTERM'));
  process.on('unhandledRejection', e => L.e('reject:', (e && e.message) || e));
  let uncaughtTimes = [];
  process.on('uncaughtException', e => {
    L.e('uncaught:', e.message);
    const now = Date.now();
    uncaughtTimes = uncaughtTimes.filter(t => now - t < 60000);
    uncaughtTimes.push(now);
    if (uncaughtTimes.length > 20) {
      L.e('too many uncaught exceptions in 60s - exiting so the host can restart clean');
      process.exit(1);
    }
  });
}

module.exports = { wavHeader, convertPcmToWav, cleanToken, tokenShape, idFrom, Queue, Hook, Session, App, resolveAccounts, resolveAccountsWithRestore, validateAccounts, loadBackupAccounts, saveBackupAccounts, makeLog, parseTokenTxt, parseConfigTxt, BACKUP_FILE, C, SETTINGS };

async function selftest() {
  const ok = (c, m) => { if (!c) throw new Error('selftest failed: ' + m); };
  ok(cleanToken('  AAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC  ').length > 20, 'cleanToken');
  ok(tokenShape('AAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC') === 'standard', 'tokenShape');
  ok(idFrom('https://discord.com/channels/111111111111111111/222222222222222222', false) === '222222222222222222', 'idFrom URL');
  ok(parseConfigTxt('GUILD=111111111111111111\nCHANNEL=222222222222222222').base.CHANNEL === '222222222222222222', 'parseConfigTxt');
  ok(parseTokenTxt('# note\nAAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC').length === 1, 'parseTokenTxt');
  await ensure(C.TMP);
  const pcm = join(C.TMP, 'selftest.pcm');
  const buf = Buffer.alloc(192000);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(1200, i);
  writeFileSync(pcm, buf);
  const files = await convertPcmToWav(pcm, join(C.TMP, 'selftest'));
  ok(files.length === 1, 'converter segments');
  const wav = readFileSync(files[0]);
  ok(wav.length === 44 + 48000 && wav.toString('ascii', 0, 4) === 'RIFF' && wav.readUInt32LE(40) === 48000, 'wav shape');
  await unlink(pcm).catch(function () {});
  await Promise.allSettled(files.map(p => unlink(p)));
  const q = new Queue(2);
  let ran = 0;
  await Promise.all([q.add(async () => { ran++; }), q.add(async () => { ran++; })]);
  ok(ran === 2 && q.size === 0, 'queue');
  console.log('SELFTEST OK (opus, parsers, converter, queue)');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) {
    selftest().then(() => process.exit(0), e => { console.error(e.message); process.exit(1); });
  } else {
  const accounts = resolveAccountsWithRestore();
  validateAccounts(accounts);
  if (saveBackupAccounts(accounts)) L.i('CONFIG saved to local backup config-backup.json (' + accounts.length + ' account(s)) - next index.js replacement will restore it automatically');
  (async () => {
    try {
      await ensure(C.DIR);
      await ensure(C.TMP);
      const apps = accounts.map((a, i) => new App(a, { cleaner: i === 0 }));
      trapAll(apps);
      L.i('starting ' + apps.length + ' account(s)');
      await Promise.allSettled(apps.map(async (a, i) => {
        if (i > 0) await sleep(i * 3000);
        return a.run();
      }));
      if (apps.length && apps.every(a => a.dead)) {
        L.e('all accounts are offline (every login failed) - check the tokens; the process stays up so other accounts can be fixed by editing config and restarting');
      }
    } catch (e) {
      L.e('fatal:', e.message);
      process.exit(1);
    }
  })();
  }
}
