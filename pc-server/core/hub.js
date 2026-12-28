'use strict';
/**
 * Hub：会话表 + 事件总线 + 统计 + 容量估算。
 *
 * 扩容相关：
 *   - maxSessions：硬上限，超过就拒绝新会话（避免无边界并发把 CPU 打爆）。
 *   - busySession：同一时刻只有一个会话在跑推理（Node 单线程 + 共享 ONNX 会话），
 *     其余会话在各自队列里等；面板据此显示“谁在算”。
 *   - capacity = floor(1 / 平均 RTF)：当前机器在当前 steps 下理论上还能带几路实时。
 *     这个数字是扩容决策的依据（要带更多路 → 降 steps / 换机器 / 加 GPU EP）。
 */

const os = require('os');
const { Session } = require('./session');
const { nowMs } = require('./util');

class Hub {
  constructor(cfg, pool) {
    this.cfg = cfg;
    this.pool = pool;
    this.sessions = new Map();
    this.routes = [];
    this.listeners = [];
    this.logs = [];
    this.rtfHistory = [];
    this.peakSessions = 0;
    this.busyKey = null;
    this.startedAt = nowMs();
    this.counters = { rejected: 0, ended: 0, audioPktsIn: 0, audioPktsOut: 0 };
    this._cpuPrev = process.cpuUsage();
    this._cpuPrevT = nowMs();
    this.cpuPct = 0;

    // 每秒一次全局统计
    this.timer = setInterval(() => this._tick(), 1000);
    if (this.timer.unref) this.timer.unref();
  }

  registerRoute(route) { this.routes.push(route); }

  on(fn) { this.listeners.push(fn); return () => { this.listeners = this.listeners.filter((f) => f !== fn); }; }

  emit(type, payload) {
    const ev = { type: type, t: nowMs(), payload: payload };
    for (const fn of this.listeners) {
      try { fn(ev); } catch (_) {}
    }
    return ev;
  }

  log(text, key) {
    const line = { t: nowMs(), level: 'info', key: key || '', text: text };
    this.logs.push(line);
    if (this.logs.length > 400) this.logs.shift();
    // 控制台也打一份，方便命令行排错
    console.log(new Date(line.t).toISOString().slice(11, 23), key ? '[' + key + ']' : '', text);
    this.emit('log', line);
    return line;
  }

  warn(text, key) {
    const line = { t: nowMs(), level: 'warn', key: key || '', text: text };
    this.logs.push(line);
    if (this.logs.length > 400) this.logs.shift();
    console.log(new Date(line.t).toISOString().slice(11, 23), key ? '[' + key + ']' : '', text);
    this.emit('log', line);
    return line;
  }

  /** 取已有会话，或按上限新建 */
  acquire(key, transport, meta) {
    const exist = this.sessions.get(key);
    if (exist) {
      exist.lastSeen = nowMs();
      exist.transport = transport; // 端口/地址可能变（重连）
      exist.meta = Object.assign({}, exist.meta, meta);
      return exist;
    }
    if (this.sessions.size >= this.cfg.maxSessions) {
      this.counters.rejected++;
      this.warn('已达并发上限 ' + this.cfg.maxSessions + '，拒绝新会话', key);
      return null;
    }
    // 音色兜底：配错/缺失时退回默认或第一个可用音色，避免整路会话起不来
    const want = meta && meta.voice;
    if (!meta) meta = {};
    if (!this.pool.hasVoice(want)) {
      meta.voice = this.pool.hasVoice(this.cfg.defaultVoice)
        ? this.cfg.defaultVoice
        : (this.pool.voices[0] || 'mv_yuqian');
    }
    const s = new Session(this, transport, meta);
    this.sessions.set(key, s);
    if (this.sessions.size > this.peakSessions) this.peakSessions = this.sessions.size;
    this.log('新会话 ' + key + '（' + meta.route + '，音色 ' + s.wantVoice + '，模式 ' + s.mode + '）', key);
    this.emit('session:new', s.snapshot());
    return s;
  }

  get(key) { return this.sessions.get(key); }

  /**
   * 同一台设备换了源端口重连时，回收它的旧会话。
   * 手机 App 重启 / 切前后台会换 UDP 源端口，不回收的话面板上会堆僵尸会话
   * （旧连接 90 秒后才超时）。这里按「同线路 + 同设备地址 + 已静默」判断。
   */
  supersede(route, devId, keepKey, minIdleMs) {
    const now = nowMs();
    const idle = minIdleMs === undefined ? 1200 : minIdleMs;
    for (const s of Array.from(this.sessions.values())) {
      if (s.key === keepKey) continue;
      if (!s.meta || s.meta.route !== route || s.meta.devId !== devId) continue;
      if (now - s.lastSeen < idle) continue;
      s.destroy('设备重连，回收旧连接');
    }
  }

  remove(key, reason) {
    if (!this.sessions.has(key)) return;
    this.sessions.delete(key);
    this.counters.ended++;
    if (this.busyKey === key) this.busyKey = null;
    this.emit('session:end', { key: key, reason: reason || '', t: nowMs() });
  }

  markBusy(key) { this.busyKey = key; }

  /** 面板操作统一入口 */
  action(name, args) {
    const a = args || {};
    const s = a.key ? this.sessions.get(a.key) : null;
    switch (name) {
      case 'session.voice':
        if (!s) return { ok: false, error: '会话不存在' };
        if (!this.pool.hasVoice(a.voice)) return { ok: false, error: '音色不存在: ' + a.voice };
        s.switchVoiceFromPanel(a.voice);
        return { ok: true };
      case 'session.mode':
        if (!s) return { ok: false, error: '会话不存在' };
        s.switchModeFromPanel(a.mode === 'bypass' ? 'bypass' : 'meanvc2');
        return { ok: true };
      case 'session.reset':
        if (!s) return { ok: false, error: '会话不存在' };
        s.resetFromPanel();
        return { ok: true };
      case 'session.kick':
        if (!s) return { ok: false, error: '会话不存在' };
        s.destroy('面板踢出');
        return { ok: true };
      case 'session.defaultVoice':
        if (!this.pool.hasVoice(a.voice)) return { ok: false, error: '音色不存在: ' + a.voice };
        this.cfg.defaultVoice = a.voice;
        this.log('默认音色 → ' + a.voice + '（只影响之后新接入的会话）');
        return { ok: true };
      case 'log.clear':
        this.logs.length = 0;
        return { ok: true };
      case 'route.addPort':
        return this._routeAction('addPort', a);
      case 'route.removePort':
        return this._routeAction('removePort', a);
      case 'route.toggle':
        return this._routeAction('toggle', a);
      case 'route.configure':
        return this._routeAction('configure', a);
      default:
        return { ok: false, error: '未知操作: ' + name };
    }
  }

  _routeAction(name, a) {
    const route = this.routes.find((r) => r.name === a.route);
    if (!route) return { ok: false, error: '线路不存在: ' + a.route };
    if (typeof route.panelAction !== 'function') return { ok: false, error: '该线路不支持面板操作' };
    try {
      return route.panelAction(name, a) || { ok: true };
    } catch (e) {
      return { ok: false, error: e && e.message || String(e) };
    }
  }

  _tick() {
    const now = nowMs();
    // 会话超时回收
    for (const s of Array.from(this.sessions.values())) {
      if (now - s.lastSeen > this.cfg.idleSeconds * 1000) {
        s.destroy('静默超时');
        continue;
      }
      if (s.inAudioMs > 0) {
        s.rtf = Math.round((s.inferMs / s.inAudioMs) * 100) / 100;
        s.inferMs = 0;
        s.inAudioMs = 0;
      }
    }
    // 全局 RTF（按各会话加权）
    let rtfSum = 0, n = 0;
    for (const s of this.sessions.values()) {
      if (s.mode === 'meanvc2' && s.engineReady !== false) { rtfSum += s.rtf || 0; n++; }
    }
    const avgRtf = n ? Math.round((rtfSum / n) * 100) / 100 : 0;
    this.rtfHistory.push(avgRtf);
    if (this.rtfHistory.length > 90) this.rtfHistory.shift();

    // 进程 CPU（单核百分比，4 核打满 = 400%）。cpuUsage 单位是微秒
    const cu = process.cpuUsage(this._cpuPrev);
    const dt = (now - this._cpuPrevT) / 1000;
    this._cpuPrev = process.cpuUsage();
    this._cpuPrevT = now;
    const pct = dt > 0 ? ((cu.user + cu.system) / 1e6 / dt) * 100 : 0;
    this.cpuPct = Math.max(0, Math.round(pct));

    this.emit('tick', this.snapshot());
  }

  snapshot() {
    const now = nowMs();
    const sessions = [];
    for (const s of this.sessions.values()) sessions.push(s.snapshot()); // Map 保持插入顺序 = 接入顺序
    const mem = process.memoryUsage();
    const rtf = this.rtfHistory.length ? this.rtfHistory[this.rtfHistory.length - 1] : 0;
    const capacity = rtf > 0.02 ? Math.floor(1 / rtf) : (this.cfg.bypassOnly ? 999 : 0);
    return {
      t: now,
      uptimeSec: Math.round((now - this.startedAt) / 1000),
      cfg: {
        defaultVoice: this.cfg.defaultVoice,
        steps: this.cfg.steps,
        threads: this.cfg.threads,
        maxLagMs: Math.round(this.cfg.maxLagSeconds * 1000),
        maxSessions: this.cfg.maxSessions,
        idleSeconds: this.cfg.idleSeconds,
        bypassOnly: this.cfg.bypassOnly,
      },
      engine: this.pool.info(),
      routes: this.routes.map((r) => r.info()),
      sessions: sessions,
      stats: {
        count: sessions.length,
        peak: this.peakSessions,
        busyKey: this.busyKey,
        avgRtf: rtf,
        capacity: capacity,
        cpuPct: this.cpuPct,
        cores: os.cpus().length,
        rssMB: Math.round(mem.rss / 1048576),
        heapMB: Math.round(mem.heapUsed / 1048576),
        rejected: this.counters.rejected,
        ended: this.counters.ended,
        pktIn: this.counters.audioPktsIn,
        pktOut: this.counters.audioPktsOut,
        totalMemMB: Math.round(os.totalmem() / 1048576),
      },
      history: this.rtfHistory.slice(-60),
      logs: this.logs.slice(-200),
    };
  }

  stop() {
    clearInterval(this.timer);
    for (const s of Array.from(this.sessions.values())) s.destroy('服务器停止');
  }
}

module.exports = { Hub };
