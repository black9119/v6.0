'use strict';
/**
 * 一个语音会话（一路手机）：线路无关。
 *
 * 线路（LAN UDP / Zego 中继 …）只负责“字节怎么进出”，
 * 本类负责：拼帧 → 48k→16k → 排队 → MeanVC2 流式推理 → 16k→48k → 交给 transport 发回。
 *
 * 关键设计：
 *   - 输入队列有硬上限（maxLagMs），超了丢最旧块：宁可断字也不让延迟无界增长。
 *   - 同会话语义：切换音色 / reset 会 flush 旧流尾音后重建流状态，避免串音。
 *   - 单会话的推理是串行的（_loop 里 await），保证输出块顺序不乱。
 */

const { Down3, Up3, FRAME48, FRAME16 } = require('./resample');
const { nowMs } = require('./util');

class Session {
  constructor(hub, transport, meta) {
    this.hub = hub;
    this.pool = hub.pool;
    this.cfg = hub.cfg;
    this.transport = transport;
    this.meta = meta; // { key, route, addr, devId, label }
    this.key = meta.key;
    this.createdAt = nowMs();
    this.lastSeen = this.createdAt;
    this.lastAudioAt = 0;

    this.voice = null;
    this.wantVoice = meta.voice || this.cfg.defaultVoice;
    this.mode = this.cfg.bypassOnly ? 'bypass' : 'meanvc2';

    this.engine = null;
    this.down = new Down3();
    this.up = new Up3();
    this.pending48 = new Float32Array(0);
    this.inQueue = [];
    this.out16 = [];
    this.out16Len = 0;
    this.ctrlQ = [];
    this.pumping = false;
    this._dead = false;

    this.inAudioMs = 0;
    this.inferMs = 0;
    this.droppedMs = 0;
    this.outAudioMs = 0;
    this.rtf = 0;
    this.txAudioMs = 0;
    this.maxLagMs = Math.max(100, Math.round(this.cfg.maxLagSeconds * 1000));
  }

  log(...a) { this.hub.log(a.join(' '), this.key); }

  /** 会话快照（面板用） */
  snapshot() {
    const now = nowMs();
    return {
      key: this.key,
      route: this.meta.route,
      addr: this.meta.addr || '',
      devId: this.meta.devId || '',
      label: this.meta.label || '',
      voice: this.voice || this.wantVoice,
      wantVoice: this.wantVoice,
      mode: this.mode,
      rtf: this.rtf,
      lagMs: this.inQueue.length * 20,
      dropMs: this.droppedMs,
      outMs: this.outAudioMs,
      inMs: this.inAudioMs,
      engineReady: !!this.engine,
      ageSec: Math.round((now - this.createdAt) / 1000),
      idleSec: this.lastAudioAt ? Math.round((now - this.lastAudioAt) / 1000) : null,
      alive: !this._dead,
    };
  }

  // -------------------------------------------------- 输出
  _sendF32(f32) {
    if (f32 && f32.length) this.transport.sendPcm(f32);
    this.outAudioMs += (f32.length / 48);
  }

  // -------------------------------------------------- 引擎生命周期（只在 _loop 内调用）
  _makeEngine(voice) {
    this.engine = this.pool.createStream(voice, (chunk) => {
      this.out16.push(chunk);
      this.out16Len += chunk.length;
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
    try { await this.engine.flush(); } catch (e) { this.log('flush 失败: ' + (e && e.message || e)); }
    this._drainOutput(true);
    this.engine = null;
  }

  _drainOutput(padTail) {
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
      this._sendF32(this.up.process(blk));
    }
    if (padTail && this.out16Len > 0) {
      const blk = new Float32Array(FRAME16);
      let fill = 0;
      for (const c of this.out16) {
        blk.set(c.subarray(0, Math.min(c.length, FRAME16 - fill)), fill);
        fill += c.length;
        if (fill >= FRAME16) break;
      }
      this.out16 = []; this.out16Len = 0;
      this._sendF32(this.up.process(blk));
    }
  }

  // -------------------------------------------------- 输入
  /** 48k int16 LE Buffer（来自线路） */
  onAudioInt16(buf) {
    this.lastSeen = nowMs();
    this.lastAudioAt = this.lastSeen;
    if (this.mode === 'bypass') {
      this.transport.sendPcmRaw(buf);
      this.outAudioMs += buf.length / 2 / 48;
      return;
    }
    if (!this.pool.loaded) {
      // 模型还没加载完：先直传，避免手机端听到死寂
      this.transport.sendPcmRaw(buf);
      this.outAudioMs += buf.length / 2 / 48;
      return;
    }
    const n = buf.length >> 1;
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = buf.readInt16LE(i * 2) / 32768;
    this.onAudioFloat48(f);
  }

  /** 48k float（来自 Zego 等线路） */
  onAudioFloat48(f) {
    this.lastSeen = nowMs();
    this.lastAudioAt = this.lastSeen;
    if (this.mode === 'bypass' || !this.pool.loaded) {
      const i16 = Buffer.allocUnsafe(f.length * 2);
      for (let i = 0; i < f.length; i++) {
        let v = f[i];
        if (v > 1) v = 1; else if (v < -1) v = -1;
        i16.writeInt16LE(Math.round(v * 32767), i * 2);
      }
      this.transport.sendPcmRaw(i16);
      this.outAudioMs += f.length / 48;
      return;
    }
    const merged = new Float32Array(this.pending48.length + f.length);
    merged.set(this.pending48, 0);
    merged.set(f, this.pending48.length);
    let off = 0;
    while (merged.length - off >= FRAME48) {
      const blk = merged.subarray(off, off + FRAME48);
      this.inQueue.push(this.down.process(blk));
      off += FRAME48;
    }
    this.pending48 = merged.slice(off);
    const maxBlocks = Math.max(1, Math.round(this.maxLagMs / 20));
    while (this.inQueue.length > maxBlocks) {
      this.inQueue.shift();
      this.droppedMs += 20;
    }
    this.kick();
  }

  enqueueCtrl(job) { this.ctrlQ.push(job); this.kick(); }

  kick() {
    if (this.pumping || this._dead) return;
    this.pumping = true;
    this._loop().catch((e) => this.log('loop 异常: ' + (e && e.stack || e))).finally(() => {
      this.pumping = false;
      if (!this._dead && (this.ctrlQ.length || (this.mode === 'meanvc2' && this.inQueue.length))) this.kick();
    });
  }

  async _loop() {
    while (!this._dead) {
      if (this.ctrlQ.length) {
        const job = this.ctrlQ.shift();
        try { await job(); } catch (e) { this.log('ctrl 异常: ' + (e && e.message || e)); }
        continue;
      }
      if (this.mode !== 'meanvc2' || !this.inQueue.length) break;
      if (!this.engine) {
        try {
          await this._ensureEngine();
        } catch (e) {
          this.log('引擎启动失败: ' + (e && e.message || e));
          this.transport.sendCtrl({ type: 'error', msg: '引擎启动失败: ' + (e && e.message || e) });
          this.inQueue.length = 0;
          break;
        }
      }
      if (!this.engine) break;
      const blk = this.inQueue.shift();
      this.hub.markBusy(this.key);
      const t0 = process.hrtime.bigint();
      try {
        await this.engine.pushPcm(blk);
      } catch (e) {
        this.log('推理失败: ' + (e && e.message || e));
        this.transport.sendCtrl({ type: 'error', msg: '推理失败: ' + (e && e.message || e) });
        this.inQueue.length = 0;
        break;
      }
      this.inferMs += Number(process.hrtime.bigint() - t0) / 1e6;
      this.inAudioMs += 20;
      this._drainOutput(false);
      this.hub.markBusy(null);
    }
  }

  async _ensureEngine() {
    if (!this.pool.loaded) {
      this.transport.sendCtrl({ type: 'status', msg: '模型加载中…' });
      await this.pool.load();
    }
    if (!this.engine || this.voice !== this.wantVoice) {
      this._makeEngine(this.wantVoice);
      this.log('引擎就绪 voice=' + this.voice + ' steps=' + this.pool.steps);
    }
  }

  // -------------------------------------------------- 控制
  async _doSwitchVoice(id) {
    if (this.cfg.bypassOnly) {
      this.transport.sendCtrl({ type: 'voice', ok: false, voice: this.voice, error: '服务器以 --bypass 启动，未加载模型' });
      return;
    }
    if (!this.pool.hasVoice(id)) {
      this.transport.sendCtrl({ type: 'voice', ok: false, voice: this.voice, error: '音色不存在: ' + id });
      return;
    }
    if (this.engine && this.voice === id) {
      this.transport.sendCtrl({ type: 'voice', ok: true, voice: id });
      return;
    }
    if (this.engine) await this._flushEngine();
    this.inQueue.length = 0;
    this.pending48 = new Float32Array(0);
    this.wantVoice = id;
    if (this.pool.loaded) this._makeEngine(id);
    this.transport.sendCtrl({ type: 'voice', ok: true, voice: id });
    this.log('切换音色 → ' + id);
    this.hub.emit('session', this.snapshot());
  }

  async _doMode(mode) {
    if (mode === 'meanvc2' && this.cfg.bypassOnly) {
      this.transport.sendCtrl({ type: 'mode', ok: false, mode: this.mode, error: '服务器以 --bypass 启动' });
      return;
    }
    if (this.mode === mode) {
      this.transport.sendCtrl({ type: 'mode', ok: true, mode: mode });
      return;
    }
    if (this.engine) await this._flushEngine();
    this.inQueue.length = 0;
    this.pending48 = new Float32Array(0);
    this.down.reset(); this.up.reset();
    this.out16 = []; this.out16Len = 0;
    this.mode = mode;
    if (mode === 'meanvc2' && this.pool.loaded) {
      try { this._makeEngine(this.wantVoice); } catch (e) { this.log(e.message); }
    }
    this.transport.sendCtrl({ type: 'mode', ok: true, mode: mode });
    this.log('切换模式 → ' + mode);
    this.hub.emit('session', this.snapshot());
  }

  async _doReset() {
    if (this.engine) await this._flushEngine();
    this.inQueue.length = 0;
    this.pending48 = new Float32Array(0);
    this.down.reset();
    this.up.reset();
    this.out16 = []; this.out16Len = 0;
    if (!this.cfg.bypassOnly && this.pool.loaded) {
      try { this._makeEngine(this.wantVoice); } catch (e) { this.log('reset 建引擎失败 ' + e.message); }
    }
    this.transport.sendCtrl({ type: 'reset', ok: true });
  }

  /** 面板操作：切音色（异步，不阻塞 HTTP） */
  switchVoiceFromPanel(id) {
    this.enqueueCtrl(async () => { await this._doSwitchVoice(id); });
    return true;
  }

  switchModeFromPanel(mode) {
    this.enqueueCtrl(async () => { await this._doMode(mode); });
    return true;
  }

  resetFromPanel() {
    this.enqueueCtrl(async () => { await this._doReset(); });
    return true;
  }

  destroy(reason) {
    if (this._dead) return;
    this._dead = true;
    try { this.transport.close(); } catch (_) {}
    this.log('会话结束' + (reason ? '（' + reason + '）' : ''));
    this.hub.remove(this.key, reason);
  }
}

module.exports = { Session };
