'use strict';
/**
 * 48k <-> 16k 重采样（与 iOS 端 rb_meanvc2、v5.0 完全同参数）。
 * 96 抽头 Blackman 窗 sinc 低通，fc = 0.16（7.68 kHz 截止）。
 */

const RES_TAPS = 96;
const RES_FC = 0.16;
const SR48 = 48000;
const SR16 = 16000;
const FRAME48 = 960; // 20 ms @48k
const FRAME16 = 320; // 20 ms @16k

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
      const base = 3 * m + RES_TAPS;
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

module.exports = { RES_TAPS, RES_FC, SR48, SR16, FRAME48, FRAME16, LP_H, Down3, Up3 };
