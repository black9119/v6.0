'use strict';
/**
 * 线路 1：局域网 UDP（LSV1 协议，手机同 WiFi 直连）
 *
 * 一个进程可以同时监听多个端口（lan.ports），用来：
 *   - 多台手机分散到不同端口，互不干扰地分线路统计
 *   - 一台手机固定端口，另一台固定另一个端口，避免同一 NAT 冲突
 *
 * 线路只做“字节进出”，音频处理全部在 core/session.js。
 */

const dgram = require('dgram');
const { FRAME48 } = require('../core/resample');
const { PairHub } = require('../core/pair');
const { nowMs } = require('../core/util');

const MAGIC = Buffer.from('LSV1', 'ascii');
const T_AUDIO = 1;
const T_CTRL = 2;

function makeTransport(route, key) {
  const t = {
    route: 'lan',
    key: key,
    seq: 0,
    sock: null,
    addr: '',
    port: 0,
    pktsOut: 0,
    bytesOut: 0,
    sendPcm: function (f32) {
      // 48k float → 20ms int16 包
      let off = 0;
      while (off < f32.length) {
        const n = Math.min(FRAME48, f32.length - off);
        const pkt = Buffer.allocUnsafe(8 + n * 2);
        MAGIC.copy(pkt, 0);
        pkt[4] = T_AUDIO;
        pkt[5] = 0;
        pkt[6] = t.seq & 0xff;
        pkt[7] = (t.seq >> 8) & 0xff;
        for (let i = 0; i < n; i++) {
          let v = f32[off + i];
          if (v > 1) v = 1; else if (v < -1) v = -1;
          pkt.writeInt16LE(Math.round(v * 32767), 8 + i * 2);
        }
        t.seq = (t.seq + 1) & 0xffff;
        off += n;
        if (t.sock) {
          try {
            t.sock.send(pkt, t.port, t.addr, () => {});
            t.pktsOut++; t.bytesOut += pkt.length;
          } catch (_) {}
        }
      }
    },
    sendPcmRaw: function (i16buf) {
      let off = 0;
      while (off < i16buf.length) {
        const n = Math.min(FRAME48, (i16buf.length - off) >> 1);
        const pkt = Buffer.allocUnsafe(8 + n * 2);
        MAGIC.copy(pkt, 0);
        pkt[4] = T_AUDIO;
        pkt[5] = 0;
        pkt[6] = t.seq & 0xff;
        pkt[7] = (t.seq >> 8) & 0xff;
        i16buf.copy(pkt, 8, off, off + n * 2);
        t.seq = (t.seq + 1) & 0xffff;
        off += n * 2;
        if (t.sock) {
          try {
            t.sock.send(pkt, t.port, t.addr, () => {});
            t.pktsOut++; t.bytesOut += pkt.length;
          } catch (_) {}
        }
      }
    },
    sendCtrl: function (obj) {
      if (!t.sock) return;
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      const pkt = Buffer.allocUnsafe(8 + body.length);
      MAGIC.copy(pkt, 0);
      pkt[4] = T_CTRL;
      pkt[5] = 0;
      pkt[6] = t.seq & 0xff;
      pkt[7] = (t.seq >> 8) & 0xff;
      body.copy(pkt, 8);
      t.seq = (t.seq + 1) & 0xffff;
      try { t.sock.send(pkt, t.port, t.addr, () => {}); } catch (_) {}
    },
    close: function () {},
  };
  return t;
}

class LanRoute {
  constructor(cfg, hub) {
    this.name = 'lan';
    this.label = '局域网 UDP';
    this.cfg = cfg;
    this.hub = hub;
    this.ports = [];      // [{port, sock, bound, err, pktsIn, bytesIn, badPkts}]
    this.transports = new Map();
    this.enabled = true;
    this.startedAt = 0;
    this.statsTimer = null;
    // duplex：对讲模式。音频进来直接转给配对的那台手机，不建 Session、不过变声。
    this.pair = cfg.duplex ? new PairHub(hub) : null;
  }

  start() {
    this.startedAt = nowMs();
    const list = this.cfg.lanPorts && this.cfg.lanPorts.length ? this.cfg.lanPorts : [9500];
    for (const p of list) this.addPort(p, true);
    this.statsTimer = setInterval(() => this._pushStats(), 1000);
    if (this.statsTimer.unref) this.statsTimer.unref();
  }

  addPort(port, quiet) {
    port = parseInt(port, 10);
    if (!(port > 0 && port < 65536)) return { ok: false, error: '端口非法' };
    if (this.ports.some((x) => x.port === port)) return { ok: false, error: '端口已存在: ' + port };
    const ent = { port: port, sock: null, bound: false, err: '', pktsIn: 0, bytesIn: 0, badPkts: 0 };
    this.ports.push(ent);
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    ent.sock = sock;
    sock.on('error', (e) => {
      ent.err = e && e.message || String(e);
      this.hub.warn('UDP ' + port + ' 出错: ' + ent.err);
    });
    sock.on('listening', () => {
      ent.bound = true;
      ent.err = '';
      this.hub.log('UDP 监听 ' + this.cfg.lanHost + ':' + port);
      this.hub.emit('routes', this.info());
    });
    sock.on('message', (msg, rinfo) => {
      ent.pktsIn++; ent.bytesIn += msg.length;
      this._onPacket(ent, msg, rinfo);
    });
    try {
      sock.bind(port, this.cfg.lanHost);
    } catch (e) {
      ent.err = e && e.message || String(e);
    }
    if (!quiet) this.hub.log('新增监听端口 ' + port);
    return { ok: true };
  }

  removePort(port) {
    port = parseInt(port, 10);
    const i = this.ports.findIndex((x) => x.port === port);
    if (i < 0) return { ok: false, error: '端口不存在' };
    if (this.ports.length <= 1) return { ok: false, error: '至少要保留一个端口' };
    const ent = this.ports[i];
    try { ent.sock.close(); } catch (_) {}
    this.ports.splice(i, 1);
    // 该端口上的会话一并回收
    for (const s of Array.from(this.hub.sessions.values())) {
      if (s.meta && s.meta.route === 'lan' && s.meta.localPort === port) s.destroy('监听端口关闭');
    }
    this.hub.log('关闭监听端口 ' + port);
    return { ok: true };
  }

  panelAction(name, a) {
    if (name === 'addPort') return this.addPort(a.port);
    if (name === 'removePort') return this.removePort(a.port);
    if (name === 'toggle') {
      this.enabled = !this.enabled;
      for (const ent of this.ports) {
        if (this.enabled) { try { ent.sock.bind(ent.port, this.cfg.lanHost); } catch (_) {} }
        else { try { ent.sock.close(); ent.bound = false; } catch (_) {} }
      }
      return { ok: true, enabled: this.enabled };
    }
    return { ok: false, error: '未知操作' };
  }

  _onPacket(ent, msg, rinfo) {
    if (msg.length < 8) { ent.badPkts++; return; }
    if (msg[0] !== 0x4c || msg[1] !== 0x53 || msg[2] !== 0x56 || msg[3] !== 0x31) { ent.badPkts++; return; }
    const type = msg[4];
    if (type === T_AUDIO) {
      const audio = msg.subarray(8);
      const key = 'lan:' + rinfo.address + ':' + rinfo.port;
      let t = this.transports.get(key);
      if (!t) {
        t = makeTransport(this, key);
        this.transports.set(key, t);
      }
      t.sock = ent.sock;
      t.addr = rinfo.address;
      t.port = rinfo.port;
      t.localPort = ent.port;
      t.lastSeen = nowMs();

      // 对讲模式：不进 Session，原样把这一帧转给配对的对端（int16 直通，零转换）
      if (this.pair) {
        this.hub.counters.audioPktsIn++;
        this.pair.touch(key, t);
        this.pair.routeRaw(key, audio);
        return;
      }

      this.hub.counters.audioPktsIn++;
      let s = this.hub.get(key);
      if (!s) {
        this.hub.supersede('lan', rinfo.address, key);
        s = this.hub.acquire(key, t, {
          key: key, route: 'lan', addr: rinfo.address + ':' + rinfo.port,
          localPort: ent.port, devId: rinfo.address, label: '手机 ' + rinfo.address,
        });
        if (!s) {
          // 超并发：回一条错误并丢弃
          t.sendCtrl({ type: 'error', msg: '服务器并发已满（' + this.cfg.maxSessions + ' 路），请稍后再试' });
          return;
        }
      }
      s.transport = t;
      s.onAudioInt16(audio);
      return;
    }
    if (type === T_CTRL) {
      let obj = null;
      try { obj = JSON.parse(msg.subarray(8).toString('utf8')); } catch (_) { ent.badPkts++; return; }
      if (!obj || typeof obj !== 'object') return;
      this._onCtrl(obj, rinfo, ent);
    }
  }

  _onCtrl(obj, rinfo, ent) {
    const key = 'lan:' + rinfo.address + ':' + rinfo.port;
    let t = this.transports.get(key);
    if (!t) {
      t = makeTransport(this, key);
      this.transports.set(key, t);
    }
    t.sock = ent.sock; t.addr = rinfo.address; t.port = rinfo.port; t.localPort = ent.port;
    t.lastSeen = nowMs();
    // 对讲模式：谁先点头「连接」谁先占住房间，后来的人自动配成一对
    if (this.pair) this.pair.touch(key, t);

    const cmd = String(obj.cmd || obj.type || '');
    const reply = (o) => t.sendCtrl(o);

    if (cmd === 'ping') { reply({ type: 'pong', t: obj.t === undefined ? 0 : obj.t }); return; }

    if (cmd === 'bye') {
      const s = this.hub.get(key);
      if (s) s.destroy('手机主动断开');
      else this.transports.delete(key);
      reply({ type: 'bye', ok: true });
      return;
    }

    if (cmd === 'hello') {
      // 对讲模式不建 Session（Session 是「变声回给自己」的模型），只做配对
      if (this.pair) {
        this.pair.touch(key, t);
        reply({
          type: 'hello', ok: true, mode: 'bypass', duplex: true,
          peer: this.pair.peerOf(key) ? 'paired' : 'waiting',
          server: 'pc-duplex',
        });
        return;
      }
      let s = this.hub.get(key);
      if (!s) {
        this.hub.supersede('lan', rinfo.address, key);
        s = this.hub.acquire(key, t, {
          key: key, route: 'lan', addr: rinfo.address + ':' + rinfo.port,
          localPort: ent.port, devId: rinfo.address, label: '手机 ' + rinfo.address,
          voice: typeof obj.voice === 'string' ? obj.voice : '',
        });
        if (!s) { reply({ type: 'error', msg: '服务器并发已满' }); return; }
      }
      s.transport = t;
      s.lastSeen = nowMs();
      // 只在这条会话还没有音频在跑时采纳手机的模式，避免中途被手机端改乱
      if (typeof obj.mode === 'string' && !s.inQueue.length && !s.engine) {
        if (obj.mode === 'bypass') s.mode = 'bypass';
        else if (obj.mode === 'meanvc2' && !this.cfg.bypassOnly) s.mode = 'meanvc2';
      }
      if (typeof obj.voice === 'string' && this.hub.pool.hasVoice(obj.voice) && s.wantVoice !== obj.voice) {
        s.enqueueCtrl(async () => { await s._doSwitchVoice(obj.voice); });
      }
      reply({
        type: 'hello', ok: true, voice: s.voice || s.wantVoice, mode: s.mode,
        server: 'pc-lan-server', ver: '6.0', steps: this.cfg.steps,
      });
      return;
    }

    const s = this.hub.get(key);
    if (!s) { reply({ type: 'error', msg: '会话不存在，请先 hello' }); return; }
    s.lastSeen = nowMs();
    s.transport = t;
    if (cmd === 'voice') {
      s.enqueueCtrl(async () => { await s._doSwitchVoice(String(obj.id || '')); });
      return;
    }
    if (cmd === 'mode') {
      s.enqueueCtrl(async () => { await s._doMode(obj.mode === 'bypass' ? 'bypass' : 'meanvc2'); });
      return;
    }
    if (cmd === 'reset') {
      s.enqueueCtrl(async () => { await s._doReset(); });
      return;
    }
    reply({ type: 'error', msg: '未知命令: ' + cmd });
  }

  _pushStats() {
    // 对讲模式：清理 20 秒没动静的 transport，把配对槽位腾出来
    // （手机换源端口重连会留下旧 key，不清就会一直占着对方）
    if (this.pair) {
      const cut = nowMs() - 20000;
      for (const [k, t] of Array.from(this.transports)) {
        if (!t.lastSeen || t.lastSeen < cut) this.pair.drop(k, '超时');
      }
    }
    for (const s of this.hub.sessions.values()) {
      if (s.meta.route !== 'lan') continue;
      s.transport.sendCtrl({
        type: 'stats', rtf: s.rtf, lagMs: s.inQueue.length * 20, dropMs: s.droppedMs,
        mode: s.mode, voice: s.voice || s.wantVoice, outMs: Math.round(s.outAudioMs), inMs: Math.round(s.inAudioMs),
      });
    }
  }

  info() {
    let pktsOut = 0, kbOut = 0;
    for (const t of this.transports.values()) { pktsOut += t.pktsOut; kbOut += t.bytesOut; }
    return {
      name: 'lan',
      label: '局域网 UDP',
      enabled: this.enabled,
      detail: this.ports.map((p) => ({
        port: p.port, bound: p.bound, err: p.err, pktsIn: p.pktsIn,
        kbIn: Math.round(p.bytesIn / 1024), badPkts: p.badPkts,
      })),
      pktsOut: pktsOut,
      kbOut: Math.round(kbOut / 1024),
      sessions: Array.from(this.hub.sessions.values()).filter((s) => s.meta.route === 'lan').length,
      duplex: this.pair ? this.pair.info() : null,
    };
  }

  stop() {
    clearInterval(this.statsTimer);
    for (const ent of this.ports) { try { ent.sock.close(); } catch (_) {} }
    this.ports = [];
    this.transports.clear();
  }
}

module.exports = { LanRoute };
