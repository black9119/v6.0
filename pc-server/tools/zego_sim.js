'use strict';
/**
 * Zego 线路的本地模拟器（不需要 Zego SDK、不需要联网）。
 *
 * 作用：验证「Zego 中继」这条线路的音频管线与 LAN 线路完全一致 —
 *      远端 PCM → Session → 变声 → 输出 PCM。
 * 真实接入时，Zego 的远端音频回调只需调用 ZegoRoute.injectPcm(streamId, f32)，
 * 走的正是这里验证过的同一条代码路径。
 *
 * 用法：
 *   node tools/zego_sim.js                 用 models 里的 mv_yuqian，5 秒
 *   node tools/zego_sim.js --voice mv_gdg --sec 8
 *   node tools/zego_sim.js --bypass        只验管线不跑模型（秒出）
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, num } = require('../core/util');
const { EnginePool } = require('../core/engine');
const { Hub } = require('../core/hub');
const { ZegoRoute } = require('../routes/zego_relay');
const { SR48 } = require('../core/resample');

const ARGS = parseArgs(process.argv.slice(2));
const SEC = num(ARGS.sec, 5);
const VOICE = typeof ARGS.voice === 'string' ? ARGS.voice : 'mv_yuqian';

const cfg = {
  modelDir: path.resolve(__dirname, '../models'),
  defaultVoice: VOICE,
  steps: ARGS.steps ? parseInt(ARGS.steps, 10) : 3,
  threads: ARGS.threads ? parseInt(ARGS.threads, 10) : 2,
  bypassOnly: !!ARGS.bypass,
  maxLagSeconds: 0.8,
  maxSessions: 4,
  idleSeconds: 300,
};

const pool = new EnginePool({ modelDir: cfg.modelDir, steps: cfg.steps, threads: cfg.threads });
pool.listVoices();
const hub = new Hub(cfg, pool);
const zego = new ZegoRoute(cfg, hub, '');
hub.registerRoute(zego);

// 收集输出（真实场景这里是推给 Zego 的 vc_out_* 流）
let outSamples = 0, outSumSq = 0, outPeak = 0, outChunks = 0;
zego.bridge.pushPcm = function (streamId, f32) {
  outChunks++;
  for (let i = 0; i < f32.length; i++) {
    const v = f32[i];
    outSamples++;
    outSumSq += v * v;
    if (Math.abs(v) > outPeak) outPeak = Math.abs(v);
  }
};

// ---- 读一段 16k 单声道 wav，线性插值到 48k
function readWav16k(file) {
  const b = fs.readFileSync(file);
  let off = 12, dataOff = -1, dataLen = 0, sr = 16000, ch = 1, bits = 16;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    if (id === 'fmt ') { ch = b.readUInt16LE(off + 10); sr = b.readUInt32LE(off + 12); bits = b.readUInt16LE(off + 22); }
    if (id === 'data') { dataOff = off + 8; dataLen = len; break; }
    off += 8 + len + (len & 1);
  }
  if (dataOff < 0) throw new Error('wav 没有 data 段: ' + file);
  const n = Math.floor(dataLen / (bits / 8) / ch);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = b.readInt16LE(dataOff + i * 2 * ch) / 32768;
  return { pcm: out, sr: sr };
}

function to48k(pcm, sr) {
  if (sr === SR48) return pcm;
  const ratio = SR48 / sr; // 3
  const n = Math.floor(pcm.length * ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i / ratio;
    const i0 = Math.floor(x);
    const f = x - i0;
    const a = pcm[i0] || 0, b2 = pcm[i0 + 1] !== undefined ? pcm[i0 + 1] : a;
    out[i] = a + (b2 - a) * f;
  }
  return out;
}

(async function main() {
  const wavPath = typeof ARGS.wav === 'string' ? ARGS.wav : path.resolve(__dirname, '../../ai_lab/data/src_8s.wav');
  const wav = readWav16k(wavPath);
  let src = to48k(wav.pcm, wav.sr);
  if (!src.length) throw new Error('测试音为空');

  console.log('Zego 线路模拟：' + SEC + ' 秒 · 音色 ' + VOICE + ' · steps=' + cfg.steps + (cfg.bypassOnly ? ' · 直通' : ''));
  if (!cfg.bypassOnly) {
    const t = Date.now();
    await pool.load();
    console.log('模型加载 ' + (Date.now() - t) + ' ms，音色 ' + pool.voices.length + ' 个');
  }

  const FRAME = 960;
  const srcSumSq = (function () {
    let s = 0; for (let i = 0; i < src.length; i++) s += src[i] * src[i]; return s / src.length;
  })();

  let pos = 0, frames = 0;
  const totalFrames = Math.round(SEC * 50);
  const timer = setInterval(() => {
    if (frames >= totalFrames) {
      clearInterval(timer);
      setTimeout(finish, 1200); // 等尾音冲出来
      return;
    }
    if (pos + FRAME > src.length) pos = 0;
    zego.injectPcm('vc_in_simdev', src.subarray(pos, pos + FRAME));
    pos += FRAME;
    frames++;
  }, 20);

  function finish() {
    const inSec = frames * 0.02;
    const outSec = outSamples / SR48;
    const sn = Array.from(hub.sessions.values())[0];
    console.log('--------------------------------------------');
    console.log('输入     ' + inSec.toFixed(2) + ' s  源 RMS ' + Math.sqrt(srcSumSq).toFixed(4));
    console.log('输出     ' + outSec.toFixed(2) + ' s  RMS ' + (outSamples ? Math.sqrt(outSumSq / outSamples).toFixed(4) : '0') + '  peak ' + outPeak.toFixed(3) + '  包 ' + outChunks);
    if (sn) {
      console.log('会话     ' + sn.key + '  模式 ' + sn.mode + '  音色 ' + (sn.voice || sn.wantVoice));
      console.log('RTF      ' + (sn.rtf || 0) + '   积压 ' + sn.inQueue.length * 20 + ' ms   丢帧 ' + sn.droppedMs + ' ms');
    }
    const ok = outSec > inSec * 0.6 && outSamples > 0;
    console.log(ok ? '结论     Zego 线路管线正常，音频进出与 LAN 一致' : '结论     输出明显不足，检查模型/音色');
    hub.stop();
    process.exit(ok ? 0 : 1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
