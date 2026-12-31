'use strict';
/**
 * 对讲配对（duplex 模式）
 *
 * ────────────────────────────────────────────────────────────────
 * 这是什么
 * ────────────────────────────────────────────────────────────────
 * 把两路客户端接成一个「房间」：A 发来的音频原样转给 B，B 的转给 A。
 * 不建 Session、不过变声引擎 —— Session 的模型是「进来 → 变声 → 回给同一台手机」，
 * 那是自听；对讲要的是「进来 → 转给另一台手机」。
 *
 * 用途：局域网通话 MVP。两台手机都用现成的「本地服务器」App 连上来，
 * PC 加 --duplex 就把它们接成一部对讲机，用来先量延迟和音质，
 * 确认「手机 ↔ PC ↔ 手机」这条路本身是通的、稳的。
 *
 * 后续把 route() 里的一行换成「先过变声再转」，就升级成带变声的对讲。
 * ────────────────────────────────────────────────────────────────
 */

class PairHub {
  constructor(hub) {
    this.hub = hub;
    this.transports = new Map(); // key -> transport（由 LanRoute 填充，须已设好 sock/addr/port）
    this.peers = new Map();      // key -> peerKey（双向都写）
    this.stats = { routed: 0, noPeer: 0, paired: 0 };
  }

  /** 登记一路 transport；若它还没有对端，就和最早一个空闲的配成一对 */
  touch(key, transport) {
    this.transports.set(key, transport);
    const exist = this.peers.get(key);
    if (exist) return exist;
    for (const [k] of this.transports) {
      if (k === key) continue;
      if (this.peers.has(k)) continue;
      this.peers.set(key, k);
      this.peers.set(k, key);
      this.stats.paired++;
      this.hub.log('对讲配对 ' + key + ' ↔ ' + k);
      return k;
    }
    return null;
  }

  /** 把一帧 float32（48k）从 key 转给对端；true 表示已转发 */
  route(key, f32) {
    const peerKey = this.peers.get(key);
    if (!peerKey) {
      this.stats.noPeer++;
      return false;
    }
    const peer = this.transports.get(peerKey);
    if (!peer || !peer.sock) {
      this.stats.noPeer++;
      return false;
    }
    peer.sendPcm(f32);
    this.stats.routed++;
    return true;
  }

  /** 原样转发 int16 音频（最快路径，零转换）；true 表示已转发 */
  routeRaw(key, i16buf) {
    const peerKey = this.peers.get(key);
    if (!peerKey) {
      this.stats.noPeer++;
      return false;
    }
    const peer = this.transports.get(peerKey);
    if (!peer || !peer.sock) {
      this.stats.noPeer++;
      return false;
    }
    peer.sendPcmRaw(i16buf);
    this.stats.routed++;
    return true;
  }

  /** 断开：解除配对，腾出槽位给后来的人 */
  drop(key, reason) {
    const peerKey = this.peers.get(key);
    this.peers.delete(key);
    this.transports.delete(key);
    if (peerKey) {
      this.peers.delete(peerKey);
      this.hub.log('对讲解除 ' + key + ' ↔ ' + peerKey + (reason ? '（' + reason + '）' : ''));
    }
  }

  /** 查某一路的对端 key（没有则 null） */
  peerOf(key) {
    return this.peers.get(key) || null;
  }

  info() {
    return {
      on: true,
      rooms: Math.floor(this.peers.size / 2),
      routed: this.stats.routed,
      noPeer: this.stats.noPeer,
    };
  }
}

module.exports = { PairHub };
