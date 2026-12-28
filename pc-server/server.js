#!/usr/bin/env node
/*
 * 本地变声服务器（iOS「本地服务器」App 的 PC 端）
 * ------------------------------------------------------------
 * 手机（同 WiFi）→ UDP 48k PCM → 本机 → 48k→16k → MeanVC2 流式变声（ONNX，CPU）
 *            → 16k→48k → UDP 48k PCM → 手机播放
 *
 * 用法：
 *   node server.js                       # 默认 UDP 9500、mv_yuqian、3 步
 *   node server.js --steps 1             # 少跑两步 DiT，慢机器上更快（音色略糙）
 *   node server.js --bypass              # 不加载模型：原声直通回传，只验证链路
 *   node server.js --port 9500 --voice mv_gdg --threads 4
 *
 * 协议见同目录 PROTOCOL.md。
 */
'use strict';

const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ------------------------------------------------------------------ 参数
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n === undefined || n.startsWith('--')) { out[k] = true; }
    else { out[k] = n; i++; }
  }
  return out;
}
const ARGS = parseArgs(process.argv.slice(2));
const PORT = ARGS.port ? parseInt(ARGS.port, 10) : 9500;
const HOST = typeof ARGS.host === 'string' ? ARGS.host : '0.0.0.0';
const MODEL_DIR = path.resolve(__dirname, typeof ARGS.models === 'string' ? ARGS.models : 'models');
const DEFAULT_VOICE = typeof ARGS.voice === 'string' ? ARGS.voice : 'mv_yuqian';
const STEPS = ARGS.steps ? Math.max(1, Math.min(4, parseInt(ARGS.steps, 10))) : 3;
const THREADS = ARGS.threads ? parseInt(ARGS.threads, 10) : Math.max(1, Math.min(4, os.cpus().length));
const BYPASS_ONLY = !!ARGS.bypass;
const MAX_LAG_S = ARGS['max-lag'] ? parseFloat(ARGS['max-lag']) : 0.8; // 输入积压上限（秒），超过丢最旧
const IDLE_S = 90; // 会话静默回收（秒）

// ------------------------------------------------------------------ 协议常量
const MAGIC = Buffer.from('LSV1', 'ascii'); // 4 字节
const T_AUDIO = 1;   // PCM int16 LE mono 48 kHz
const T_CTRL = 2;    // JSON UTF-8
const SR48 = 48000;
const FRAME48 = 960;   // 20 ms @48k
const FRAME16 = 320;   // 20 ms @16k

function nowMs() { return Date.now(); }
function log(...a) { console.log(new Date().toISOString().slice(11, 23), ...a); }

// ------------------------------------------------------------------ 48k <-> 16k 重采样
// 与 iOS 端 rb_meanvc2 同参数：96 抽头 Blackman 窗 sinc 低通，fc=0.16（7.68 kHz）
const RES_TAPS = 96;
const RES_FC = 0.16;
function designLowpass() {
  const M = (RES_TAPS - 1) / 2;
  const h = new Float32Array(RES_TAPS);
  let sum = 0;
  for (let k = 0; k < RES_TAPS; k++) {
    const x = k - M;
    const s = Math.abs(x) < 1e-9 ? 2 * RES_FC : Math.sin(2 * Math.PI * RES_FC * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (RES_TAPS - 1)) +
              0.08 * Math.cos((4 * Math.PI * k) / (RES_TAPS - 1));
    h[k] = s * w;
    sum += h[k];
  }
  for (let k = 0; k < RES_TAPS; k++) h[k] /= sum;
  return h;
}
const LP_H = designLowpass();

/** 48k float → 16k float，3:1 抽取。输入必须是 960 的整数倍，输出 = 输入/3。 */
class Down3 {
  constructor() { this.prev = new Float32Array(RES_TAPS); }
  reset() { this.prev.fill(0); }
  process(block) {
    const nIn = block.length;
    const nOut = Math.floor(nIn / 3);
    const ext = new Float32Array(RES_TAPS + nIn);
    ext.set(this.prev, 0);
    ext.set(block, RES_TAPS);
    const out = new Float32Array(nOut);
    for (let m = 0; m < nOut; m++) {
      let acc = 0;
      const base = 3 * m + RES_TAPS; // 因果对齐（群延迟约 1 ms）
      for (let k = 0; k < RES_TAPS; k++) acc += LP_H[k] * ext[base - k];
      out[m] = acc;
    }
    this.prev.set(ext.subarray(ext.length - RES_TAPS));
    return out;
  }
}

/** 16k float → 48k float，1:3 插值。输入必须是 320 的整数倍，输出 = 输入*3。 */
class Up3 {
  constructor() { this.carry = new Float32Array(RES_TAPS); }
  reset() { this.carry.fill(0); }
  process(block) {
    const out = new Float32Array(block.length * 3 + RES_TAPS);
    out.set(this.carry, 0);
    for (let i = 0; i < block.length; i++) {
      const x = block[i];
      if (x === 0) continue;
      const base = 3 * i;
      for (let k = 0; k < RES_TAPS; k++) out[base + k] += 3 * LP_H[k] * x;
    }
    const res = out.slice(0, block.length * 3);
    this.carry.set(out.subarray(block.length * 3));
    return res;
  }
}

// ------------------------------------------------------------------ 音色（spk_<短名>.f32 → mv_<短名>）
function listVoices() {
  let files = [];
  try { files = fs.readdirSync(MODEL_DIR); } catch (_) {}
  return files.filter((f) => /^spk_.+\.f32$/.test(f)).map((f) => 'mv_' + f.slice(4, -4)).sort();
}
const VOICES = listVoices();
const spkCache = new Map();
function loadSpk(voiceId) {
  if (spkCache.has(voiceId)) return spkCache.get(voiceId);
  if (!/^mv_[a-z0-9_]+$/.test(voiceId)) return null;
  const p = path.join(MODEL_DIR, 'spk_' + voiceId.slice(3) + '.f32');
  if (!fs.existsSync(p)) return null;
  const buf = fs.readFileSync(p);
  if (buf.length !== 1024) return null;
  const arr = new Float32Array(256);
  for (let i = 0; i < 256; i++) arr[i] = buf.readFloatLE(i * 4);
  spkCache.set(voiceId, arr);
  return arr;
}

// ------------------------------------------------------------------ 模型
let ort = null;
let MeanVC2Stream = null;
let SESSIONS = null;
let modelsLoaded = false;
let modelsPromise = null;

function loadModels() {
  if (modelsLoaded) return Promise.resolve();
  if (!modelsPromise) modelsPromise = _loadModels();
  return modelsPromise;
}

async function _loadModels() {
  const t0 = Date.now();
  log('加载 ONNX 模型（' + MODEL_DIR + '）…');
  ort = require('onnxruntime-node');
  MeanVC2Stream = require('./mv2_engine.js').MeanVC2Stream;
  const so = { intraOpNumThreads: THREADS, interOpNumThreads: 1 };
  SESSIONS = {
    content: await ort.InferenceSession.create(path.join(MODEL_DIR, 'content_160ms.onnx'), so),
    dit: await ort.InferenceSession.create(path.join(MODEL_DIR, 'dit_120ms.onnx'), so),
    vocoder: await ort.InferenceSession.create(path.join(MODEL_DIR, 'vocoder.onnx'), so),
  };
  modelsLoaded = true;
  log(`模型加载完成 ${Date.now() - t0} ms（steps=${STEPS} threads=${THREADS}）`);
}

// ------------------------------------------------------------------ 会话
const sessions = new Map();

class Session {
  constructor(key, rinfo, voice) {
    this.key = key;
    this.rinfo = rinfo;
    this.voice = null;
    this.wantVoice = voice || DEFAULT_VOICE;
    this.mode = BYPASS_ONLY ? 'bypass' : 'meanvc2';
    this.engine = null;
    this.down = new Down3();
    this.up = new Up3();
    this.pending48 = new Float32Array(0);
    this.inQueue = [];          // 16k Float32Array(320) 待推理
    this.out16 = [];            // 16k Float32Array 块（引擎吐出 160 一帧）
    this.out16Len = 0;
    this.ctrlQ = [];            // 控制任务队列（语音切换 / 重置等）
    this.pumping = false;
    this.seqOut = 0;
    this.lastSeen = nowMs();
    this.lastAudioAt = 0;
    // 统计窗口
    this.inAudioMs = 0;
    this.inferMs = 0;
    this.droppedMs = 0;
    this.outAudioMs = 0;
    this.rtf = 0;
    this.createdAt = nowMs();
    // 触发首次 HELLO 时若模型未加载完，等模型
    this.needModel = false;
  }

  log(...a) { log('[' + this.key + ']', ...a); }

  sendCtrl(obj) {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const pkt = Buffer.alloc(8 + payload.length);
    MAGIC.copy(pkt, 0);
    pkt[4] = T_CTRL;
    pkt[5] = 0;
    pkt[6] = 0; pkt[7] = 0;
    payload.copy(pkt, 8);
    try { sock.send(pkt, this.rinfo.port, this.rinfo.address); } catch (_) {}
  }

  sendAudioFloat(f32) {
    // f32：48k float，长度必须是 960 的倍数
    const n = f32.length;
    for (let off = 0; off + FRAME48 <= n; off += FRAME48) {
      const pkt = Buffer.alloc(8 + FRAME48 * 2);
      MAGIC.copy(pkt, 0);
      pkt[4] = T_AUDIO;
      pkt[5] = 0;
      pkt[6] = this.seqOut & 0xff;
      pkt[7] = (this.seqOut >> 8) & 0xff;
      this.seqOut = (this.seqOut + 1) & 0xffff;
      let p = 8;
      for (let i = 0; i < FRAME48; i++) {
        let v = f32[off + i];
        if (v > 1) v = 1; else if (v < -1) v = -1;
        pkt.writeInt16LE(Math.round(v * 32767), p);
        p += 2;
      }
      try { sock.send(pkt, this.rinfo.port, this.rinfo.address); } catch (_) {}
      this.outAudioMs += 20;
    }
  }

  sendAudioInt16(pcmBuf) {
    // 直通：原样回传 PCM（允许任意偶数长度，按 960 样本一包切）
    const samples = pcmBuf.length / 2;
    for (let off = 0; off < samples; off += FRAME48) {
      const n = Math.min(FRAME48, samples - off);
      const pkt = Buffer.alloc(8 + n * 2);
      MAGIC.copy(pkt, 0);
      pkt[4] = T_AUDIO;
      pkt[5] = 0;
      pkt[6] = this.seqOut & 0xff;
      pkt[7] = (this.seqOut >> 8) & 0xff;
      this.seqOut = (this.seqOut + 1) & 0xffff;
      pcmBuf.copy(pkt, 8, off * 2, (off + n) * 2);
      try { sock.send(pkt, this.rinfo.port, this.rinfo.address); } catch (_) {}
      this.outAudioMs += (n / FRAME48) * 20;
    }
  }

  // ------------------------------------------------ 引擎生命周期（只在 _loop 内调用）
  _makeEngine(voice) {
    const spk = loadSpk(voice);
    if (!spk) throw new Error('音色不存在: ' + voice);
    const seed = (Math.random() * 0x7fffffff) | 0;
    this.engine = new MeanVC2Stream(ort, SESSIONS, spk, {
      steps: STEPS,
      seed,
      onOutput: (chunk) => {
        this.out16.push(chunk);
        this.out16Len += chunk.length;
      },
    });
    this.voice = voice;
    this.wantVoice = voice;
    this.down.reset();
    this.up.reset();
    this.pending48 = new Float32Array(0);
    this.out16 = [];
    this.out16Len = 0;
  }

  async _flushEngine() {
    if (!this.engine) return;
    try { await this.engine.flush(); } catch (e) { this.log('flush 失败:', e.message); }
    this._drainOutput(true);
    this.engine = null;
  }

  _drainOutput(padTail) {
    // out16 里是 16k float 块（160 样本一帧）；按 320 一包上采样回 48k 发走
    while (this.out16Len >= FRAME16) {
      const blk = new Float32Array(FRAME16);
      let fill = 0;
      while (fill < FRAME16 && this.out16.length) {
        const c = this.out16[0];
        const need = FRAME16 - fill;
        if (c.length <= need) {
          blk.set(c, fill); fill += c.length; this.out16.shift();
        } else {
          blk.set(c.subarray(0, need), fill); this.out16[0] = c.subarray(need); fill += need;
        }
      }
      this.out16Len -= FRAME16;
      const up = this.up.process(blk);
      this.sendAudioFloat(up);
    }
    if (padTail && this.out16Len > 0) {
      const blk = new Float32Array(FRAME16);
      let fill = 0;
      for (const c of this.out16) { blk.set(c.subarray(0, Math.min(c.length, FRAME16 - fill)), fill); fill += c.length; if (fill >= FRAME16) break; }
      this.out16 = []; this.out16Len = 0;
      this.sendAudioFloat(this.up.process(blk));
    }
  }

  // ------------------------------------------------ 输入
  onAudio(buf) {
    this.lastSeen = nowMs();
    this.lastAudioAt = this.lastSeen;
    if (this.mode === 'bypass' || !modelsLoaded && BYPASS_ONLY) {
      this.sendAudioInt16(buf);
      return;
    }
    const n = buf.length >> 1;
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = buf.readInt16LE(i * 2) / 32768;
    // 拼接 pending48
    const merged = new Float32Array(this.pending48.length + n);
    merged.set(this.pending48, 0);
    merged.set(f, this.pending48.length);
    let off = 0;
    while (merged.length - off >= FRAME48) {
      const blk = merged.subarray(off, off + FRAME48);
      const b16 = this.down.process(blk);
      this.inQueue.push(b16);
      off += FRAME48;
    }
    this.pending48 = merged.slice(off);
    // 积压上限：超了丢最旧的块（保延迟，丢帧计数）
    const maxBlocks = Math.max(1, Math.round((MAX_LAG_S * 1000) / 20));
    while (this.inQueue.length > maxBlocks) {
      this.inQueue.shift();
      this.droppedMs += 20;
    }
    this.kick();
  }

  enqueueCtrl(job) { this.ctrlQ.push(job); this.kick(); }

  kick() {
    if (this.pumping) return;
    this.pumping = true;
    this._loop().catch((e) => this.log('loop 异常:', e && e.stack || e)).finally(() => {
      this.pumping = false;
      if (this.ctrlQ.length || (this.mode === 'meanvc2' && this.inQueue.length)) {
        if (!this._dead) this.kick();
      }
    });
  }

  async _loop() {
    while (!this._dead) {
      if (this.ctrlQ.length) {
        const job = this.ctrlQ.shift();
        try { await job(); } catch (e) { this.log('ctrl 异常:', e && e.message || e); }
        continue;
      }
      if (this.mode !== 'meanvc2' || !this.inQueue.length) break;
      if (!this.engine) {
        try {
          await this._ensureModelsAndEngine();
        } catch (e) {
          this.log('引擎启动失败:', e && e.message || e);
          this.sendCtrl({ type: 'error', msg: '引擎启动失败: ' + (e && e.message || e) });
          this.inQueue.length = 0;
          break;
        }
      }
      if (!this.engine) break;
      const blk = this.inQueue.shift();
      const t0 = process.hrtime.bigint();
      try {
        await this.engine.pushPcm(blk);
      } catch (e) {
        this.log('推理失败:', e && e.message || e);
        this.sendCtrl({ type: 'error', msg: '推理失败: ' + (e && e.message || e) });
        this.inQueue.length = 0;
        break;
      }
      const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
      this.inferMs += dtMs;
      this.inAudioMs += 20;
      this._drainOutput(false);
    }
  }

  async _ensureModelsAndEngine() {
    if (!modelsLoaded) {
      this.sendCtrl({ type: 'status', msg: '模型加载中…' });
      await loadModels();
    }
    if (!this.engine || this.voice !== this.wantVoice) {
      this._makeEngine(this.wantVoice);
      this.log('引擎就绪 voice=' + this.voice + ' steps=' + STEPS);
    }
  }

  // ------------------------------------------------ 控制
  async _doSwitchVoice(id) {
    if (BYPASS_ONLY) { this.sendCtrl({ type: 'voice', ok: false, voice: this.voice, error: '服务器以 --bypass 启动，未加载模型' }); return; }
    if (!loadSpk(id)) { this.sendCtrl({ type: 'voice', ok: false, voice: this.voice, error: '音色不存在: ' + id }); return; }
    if (this.engine && this.voice === id) { this.sendCtrl({ type: 'voice', ok: true, voice: id }); return; }
    if (this.engine) await this._flushEngine();
    this.inQueue.length = 0;
    this.pending48 = new Float32Array(0);
    this.wantVoice = id;
    // 立刻装载（让回包时引擎已就绪；模型已在内存，只是新建流状态）
    if (modelsLoaded) { this._makeEngine(id); }
    this.sendCtrl({ type: 'voice', ok: true, voice: id });
    this.log('切换音色 →', id);
  }

  async _doReset() {
    if (this.engine) await this._flushEngine();
    this.inQueue.length = 0;
    this.pending48 = new Float32Array(0);
    this.down.reset();
    this.up.reset();
    this.out16 = []; this.out16Len = 0;
    if (!BYPASS_ONLY && modelsLoaded) {
      try { this._makeEngine(this.wantVoice); } catch (e) { this.log('reset 建引擎失败', e.message); }
    }
    this.sendCtrl({ type: 'reset', ok: true });
  }

  destroy() {
    this._dead = true;
  }
}

function getOrCreate(key, rinfo, voice) {
  let s = sessions.get(key);
  if (!s) {
    s = new Session(key, rinfo, voice || DEFAULT_VOICE);
    sessions.set(key, s);
    log(`新会话 ${key}（默认音色 ${s.wantVoice}，模式 ${s.mode}）`);
  } else {
    s.rinfo = rinfo;
    s.lastSeen = nowMs();
  }
  return s;
}

// ------------------------------------------------------------------ 控制消息
function handleCtrl(msg, rinfo) {
  let obj;
  try { obj = JSON.parse(msg.toString('utf8')); } catch (_) { return; }
  const key = rinfo.address + ':' + rinfo.port;
  const cmd = obj && obj.cmd;
  if (cmd === 'hello') {
    const s = getOrCreate(key, rinfo, obj.voice);
    s.lastSeen = nowMs();
    // 握手时手机带来的模式优先（会话还是干净的才直接采纳）
    const wantMode = obj.mode === 'bypass' ? 'bypass' : (obj.mode === 'meanvc2' ? 'meanvc2' : null);
    if (wantMode && !s.engine && s.inQueue.length === 0 && s.ctrlQ.length === 0) {
      if (wantMode === 'bypass') s.mode = 'bypass';
      else if (!BYPASS_ONLY) s.mode = 'meanvc2';
    }
    s.sendCtrl({
      type: 'hello', ok: true, sr: SR48, voice: s.wantVoice, mode: s.mode, steps: STEPS,
      rtf: s.rtf, voices: VOICES, models: modelsLoaded, bypassOnly: BYPASS_ONLY,
    });
    if (obj.voice && obj.voice !== s.wantVoice) {
      s.wantVoice = obj.voice;
    }
    return;
  }
  const s = sessions.get(key);
  if (!s) return;
  s.lastSeen = nowMs();
  if (cmd === 'ping') {
    s.sendCtrl({ type: 'pong', t: obj.t });
  } else if (cmd === 'voice') {
    const id = obj.id || obj.voice;
    s.enqueueCtrl(async () => { await s._doSwitchVoice(id); });
  } else if (cmd === 'mode') {
    const mode = obj.mode === 'bypass' ? 'bypass' : 'meanvc2';
    s.enqueueCtrl(async () => {
      if (mode === 'meanvc2' && BYPASS_ONLY) { s.sendCtrl({ type: 'mode', ok: false, mode: s.mode, error: '服务器以 --bypass 启动' }); return; }
      if (s.mode === mode) { s.sendCtrl({ type: 'mode', ok: true, mode }); return; }
      if (s.engine) await s._flushEngine();
      s.inQueue.length = 0; s.pending48 = new Float32Array(0); s.down.reset(); s.up.reset();
      s.out16 = []; s.out16Len = 0;
      s.mode = mode;
      if (mode === 'meanvc2' && modelsLoaded) { try { s._makeEngine(s.wantVoice); } catch (e) { s.log(e.message); } }
      s.sendCtrl({ type: 'mode', ok: true, mode });
      s.log('切换模式 →', mode);
    });
  } else if (cmd === 'reset') {
    s.enqueueCtrl(async () => { await s._doReset(); });
  } else if (cmd === 'bye') {
    s.enqueueCtrl(async () => { if (s.engine) await s._flushEngine(); s.destroy(); });
  }
}

// ------------------------------------------------------------------ UDP
const sock = dgram.createSocket('udp4');
sock.on('error', (e) => { log('socket 错误:', e.message); });
sock.on('message', (msg, rinfo) => {
  if (msg.length < 8) return;
  if (msg[0] !== 0x4c || msg[1] !== 0x53 || msg[2] !== 0x56 || msg[3] !== 0x31) return; // 'LSV1'
  const type = msg[4];
  if (type === T_CTRL) {
    handleCtrl(msg.subarray(8), rinfo);
  } else if (type === T_AUDIO) {
    const key = rinfo.address + ':' + rinfo.port;
    const s = getOrCreate(key, rinfo);
    s.onAudio(msg.subarray(8));
  }
});

function localIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const ni of ifs[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

// ------------------------------------------------------------------ 定时：统计 & 回收
setInterval(() => {
  const now = nowMs();
  for (const [key, s] of sessions) {
    if (s._dead) { sessions.delete(key); continue; }
    if (now - s.lastSeen > IDLE_S * 1000) {
      log(`会话超时回收 ${key}`);
      s.destroy();
      sessions.delete(key);
      continue;
    }
    if (s.inAudioMs > 0) {
      s.rtf = Math.round((s.inferMs / s.inAudioMs) * 100) / 100;
      s.inferMs = 0; s.inAudioMs = 0;
    }
    if (now - s.lastAudioAt < 3000) {
      const say = `voice=${s.voice || s.wantVoice} mode=${s.mode} rtf=${s.rtf} lag=${s.inQueue.length * 20}ms drop=${s.droppedMs}ms out=${(s.outAudioMs / 1000).toFixed(1)}s rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`;
      log(`[stats] ${key} ${say}`);
      s.sendCtrl({ type: 'stats', rtf: s.rtf, lagMs: s.inQueue.length * 20, droppedMs: s.droppedMs, mode: s.mode, voice: s.voice || s.wantVoice });
    }
  }
}, 1000).unref();

process.on('SIGINT', () => {
  log('收到 Ctrl+C，退出');
  try { sock.close(); } catch (_) {}
  process.exit(0);
});

// ------------------------------------------------------------------ 启动
(async () => {
  log('==============================================');
  log('  本地变声服务器（MeanVC2 流式）  v1.0');
  log('==============================================');
  const ips = localIPs();
  log('本机局域网 IP：' + (ips.length ? ips.join('  ') : '（未检测到，检查 WiFi）'));
  log(`监听 UDP ${HOST}:${PORT}   音色=${DEFAULT_VOICE}   steps=${STEPS}   threads=${THREADS}`);
  log('可用音色(' + VOICES.length + ')：' + VOICES.map((v) => v.slice(3)).join(' '));
  if (BYPASS_ONLY) {
    log('模式：--bypass 原声直通（不加载模型，只验证手机↔PC 链路）');
  } else {
    try {
      await loadModels();
    } catch (e) {
      log('模型加载失败：' + (e && e.message || e));
      log('可先用 --bypass 启动只测链路。');
      process.exit(1);
    }
  }
  sock.bind(PORT, HOST, () => {
    log(`服务器已就绪，等手机连接（手机 App 里填 ${ips[0] || '本机IP'}:${PORT}）`);
    log('提示：Windows 首次监听会弹防火墙，请点“允许访问”（专用网络）。');
  });
})();