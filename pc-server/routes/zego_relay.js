'use strict';
/**
 * 线路 2：Zego 中继（跨网络，手机不在同一 WiFi 时用）
 *
 * ────────────────────────────────────────────────────────────────
 * 为什么要有这条线路
 * ────────────────────────────────────────────────────────────────
 * LAN-UDP 只在一个局域网里成立。手机用 4G / 在外面 / 在另一个网段时就接不上。
 * Zego 的价值是：它负责 NAT 穿透、丢包重传、抖动缓冲、跨网寻址，
 * 我们只需要在 PC 上挂一个 SDK 客户端，作为“中继节点”加入房间取音频。
 *
 * 目标拓扑（一台 PC 带多台手机）：
 *
 *   手机A ──推流 vc_in_A─┐
 *                        ├─ Zego 云 ──→ PC（本程序）：取出 vc_in_* 的 PCM
 *   手机B ──推流 vc_in_B─┘                 → 变声 → 推 vc_out_A / vc_out_B
 *                                          → 手机端播放 vc_out_<自己>
 *
 *   PC 只是房间里的一个“哑终端”，音频全部走 Zego；
 *   多台手机就是多个 streamId，会话模型与 LAN 完全一致（hub.acquire）。
 *
 * ────────────────────────────────────────────────────────────────
 * 现在的状态（重要，不说清楚会误导）
 * ────────────────────────────────────────────────────────────────
 * 本文件已经把**线路适配层**接好了：PCM 进 → Session → 变声 → PCM 出。
 * 但真正跟 Zego 云通信需要官方 Node.js SDK（zego-express-engine，含平台二进制），
 * 这一步没有凭据（AppID / AppSign / Server 地址）无法完成，也不能凭空编造 API 调用。
 * 所以：
 *   - SDK 未安装 → 本线路显示「待接入」，不参与运行，不影响 LAN 线路。
 *   - SDK 已安装 → 走下面 TODO 的三个接入点，接口名以官方文档为准。
 *
 * 你可以先在本机验证这条线路的音频质量（不需要 SDK）：
 *   node tools/zego_sim.js          # 模拟一路远端 PCM 注入 → 变声 → 打印输出
 * 走的代码路径与真实 Zego 回调完全一致。
 *
 * ────────────────────────────────────────────────────────────────
 * 接入时需要做的三件事（拿到 AppID 后）
 * ────────────────────────────────────────────────────────────────
 * 1) 装 SDK：npm i zego-express-engine（Windows 需配套 libzegozegoexpressengine.dll）
 * 2) 初始化 + 登录房间：createEngine(appId, appSign) → loginRoom(roomId, user)
 * 3) 音频进出（两个方向各一处）：
 *    - 进：订阅 vc_in_* 流，开启自定义音频前处理 / 拉取 PCM 回调，
 *          回调里 invoke this.injectPcm(streamId, Float32Array48k)
 *    - 出：造一个自定义采集的推流器推 vc_out_*，
 *          transport.sendPcm 里把 PCM 交给它（hook 见 bridge.pushPcm）
 *
 * 房间与流命名约定（手机端按这个命名，PC 端不用改代码就能扩容）：
 *   房间：<roomPrefix><房间号>          默认前缀 vc_
 *   上行：<inStreamPrefix><deviceId>    默认前缀 vc_in_
 *   下行：<outStreamPrefix><deviceId>   默认前缀 vc_out_
 */

const fs = require('fs');
const path = require('path');
const { FRAME48 } = require('../core/resample');
const { nowMs } = require('../core/util');

/** Zego 侧 transport：把 PCM 交给 bridge（真实 SDK 或模拟器） */
function makeTransport(route, streamId) {
  const t = {
    route: 'zego',
    key: 'zego:' + streamId,
    streamId: streamId,
    seq: 0,
    pktsOut: 0,
    sendPcm: function (f32) {
      // 真实场景优先交出 float32，让 SDK 自己处理格式；没有 SDK 时退化为统计
      if (route.bridge && route.bridge.pushPcm) {
        try { route.bridge.pushPcm(t.streamId, f32); } catch (_) {}
      }
      t.pktsOut++;
      route.outBytes += f32.length * 4;
    },
    sendPcmRaw: function (i16buf) {
      const n = i16buf.length >> 1;
      const f = new Float32Array(n);
      for (let i = 0; i < n; i++) f[i] = i16buf.readInt16LE(i * 2) / 32768;
      t.sendPcm(f);
    },
    sendCtrl: function (obj) {
      // Zego 侧没有 UDP 控制包，控制信息走 Zego 的 SEI/自定义消息；
      // 现在只记录，后续在 bridge 里实现
      if (route.bridge && route.bridge.sendCtrl) {
        try { route.bridge.sendCtrl(t.streamId, obj); } catch (_) {}
      }
    },
    close: function () {},
  };
  return t;
}

class ZegoRoute {
  constructor(cfg, hub, cfgPath) {
    this.name = 'zego';
    this.label = 'Zego 中继';
    this.cfg = cfg;
    this.hub = hub;
    this.cfgPath = cfgPath || '';
    this.enabled = !!cfg.zegoEnabled;
    this.sdkUrl = cfg.zegoServer || '';
    this.appId = cfg.zegoAppId || 0;
    this.hasSign = !!cfg.zegoAppSign;
    this.roomPrefix = cfg.zegoRoomPrefix || 'vc_';
    this.inPrefix = cfg.zegoInPrefix || 'vc_in_';
    this.outPrefix = cfg.zegoOutPrefix || 'vc_out_';
    this.sdk = null;
    this.sdkState = 'missing'; // missing | loading | ready | error
    this.sdkError = '';
    this.bridge = { pushPcm: null, sendCtrl: null }; // 由 SDK 接入层填充
    this.rooms = [];
    this.outBytes = 0;
    this.inBytes = 0;
    this.startedAt = 0;
  }

  start() {
    this.startedAt = nowMs();
    if (!this.enabled) {
      this.hub.log('Zego 线路未启用（config.json 里 zego.enabled=true 可启用）');
      return;
    }
    this._tryLoadSdk();
  }

  _tryLoadSdk() {
    this.sdkState = 'loading';
    let mod = null;
    try {
      mod = require('zego-express-engine');
    } catch (e) {
      this.sdkState = 'missing';
      this.sdkError = '未安装 zego-express-engine';
      this.hub.warn('Zego 线路待接入：' + this.sdkError + '（LAN 线路不受影响）');
      return;
    }
    if (!this.appId || !this.hasSign) {
      this.sdkState = 'error';
      this.sdkError = 'SDK 已安装，但缺少 AppID / AppSign';
      this.hub.warn('Zego 线路配置不全：' + this.sdkError);
      return;
    }
    // ---- 真实接入点（拿到 AppID 后在这里落地，接口以官方文档为准）----
    // const { ZegoExpressEngine } = mod;
    // this.sdk = new ZegoExpressEngine(this.appId, this.appSign);
    // this.bridge.pushPcm = (streamId, f32) => this.sdk.sendCustomAudioPcm(this.outPrefix + dev, f32);
    // this.bridge.sendCtrl = (streamId, obj) => this.sdk.sendCustomCommand(roomId, JSON.stringify(obj));
    // this.sdk.on('remoteAudioPcm', (streamId, f32) => this.injectPcm(streamId, f32));
    this.sdk = mod;
    this.sdkState = 'error';
    this.sdkError = 'SDK 已加载，但接入层尚未按你的 AppID 落地（见 routes/zego_relay.js 注释）';
    this.hub.warn('Zego 线路：' + this.sdkError);
  }

  /**
   * 注入一路远端 PCM（48k float32）。
   * 真实 Zego 回调与本地模拟器都走这里，行为完全一致。
   */
  injectPcm(streamId, f32) {
    const devId = String(streamId).replace(this.inPrefix, '') || String(streamId);
    const key = 'zego:' + devId;
    let s = this.hub.get(key);
    if (!s) {
      const t = makeTransport(this, devId);
      s = this.hub.acquire(key, t, {
        key: key, route: 'zego', addr: 'zego://' + streamId,
        devId: devId, label: 'Zego ' + devId, localPort: 0,
      });
      if (!s) return false;
    }
    this.inBytes += f32.length * 4;
    s.onAudioFloat48(f32);
    return true;
  }

  panelAction(name, a) {
    if (name === 'toggle') {
      this.enabled = !this.enabled;
      if (this.enabled) this._tryLoadSdk();
      else { this.sdk = null; this.sdkState = 'missing'; }
      this._persist();
      return { ok: true, enabled: this.enabled };
    }
    if (name === 'configure') {
      if (a.appId !== undefined) this.appId = parseInt(a.appId, 10) || 0;
      if (a.appSign !== undefined) this.hasSign = !!a.appSign;
      if (a.server !== undefined) this.sdkUrl = String(a.server);
      if (a.roomPrefix !== undefined) this.roomPrefix = String(a.roomPrefix) || 'vc_';
      if (a.inPrefix !== undefined) this.inPrefix = String(a.inPrefix) || 'vc_in_';
      if (a.outPrefix !== undefined) this.outPrefix = String(a.outPrefix) || 'vc_out_';
      if (a.enabled !== undefined) this.enabled = !!a.enabled;
      this._persist(a);
      if (this.enabled) this._tryLoadSdk();
      return { ok: true };
    }
    return { ok: false, error: '未知操作' };
  }

  /** 把面板上的改动写回 config.json（AppSign 只在本地落盘，不回传前端） */
  _persist(patch) {
    if (!this.cfgPath) return;
    let base = {};
    try { base = JSON.parse(fs.readFileSync(this.cfgPath, 'utf8')); } catch (_) {}
    base.zego = Object.assign({}, base.zego || {}, {
      enabled: this.enabled,
      appId: this.appId,
      server: this.sdkUrl,
      roomPrefix: this.roomPrefix,
      inStreamPrefix: this.inPrefix,
      outStreamPrefix: this.outPrefix,
    });
    if (patch && patch.appSign) base.zego.appSign = String(patch.appSign);
    try {
      fs.writeFileSync(this.cfgPath, JSON.stringify(base, null, 2), 'utf8');
      this.hub.log('Zego 配置已写入 ' + path.basename(this.cfgPath));
    } catch (e) {
      this.hub.warn('写配置失败: ' + e.message);
    }
  }

  info() {
    return {
      name: 'zego',
      label: 'Zego 中继',
      enabled: this.enabled,
      sdkState: this.sdkState,
      sdkError: this.sdkError,
      detail: {
        appId: this.appId || 0,
        hasSign: this.hasSign,
        roomPrefix: this.roomPrefix,
        inPrefix: this.inPrefix,
        outPrefix: this.outPrefix,
        rooms: this.rooms.length,
        kbIn: Math.round(this.inBytes / 1024),
        kbOut: Math.round(this.outBytes / 1024),
      },
      sessions: Array.from(this.hub.sessions.values()).filter((s) => s.meta.route === 'zego').length,
    };
  }

  stop() {
    if (this.sdk && typeof this.sdk.logoutRoom === 'function') {
      try { this.sdk.logoutRoom(); } catch (_) {}
    }
  }
}

module.exports = { ZegoRoute };
