/* MeanVC2 流式引擎（纯 JS，浏览器 / Node 共用）
 * 与 meanvc2/int8/pipeline.py（120ms 预设）逐步对齐：kaldi fbank(80) → FastU2++ content encoder(19 帧窗, 步长 16, 带 att/cnn cache)
 * → 4× 线性上采样 cond(256) → mean-flow DiT（12 帧块 + 4 帧前瞻，3 步，KV cache 跨块）→ Vocos vocoder(int8 onnx) → 流式 ISTFT。
 * 在线化改动（相对离线整段推理）：上采样改成因果分段线性插值；vocoder 带左右上下文窗口流式调用；ISTFT 按帧增量叠加归一化。
 */
(function (global) {
  'use strict';
  const SR = 16000, NFFT = 512, FL = 400, FS = 160;
  const INT16_SCALE = 32768 / 32767;

  /* ---------------- 定点 FFT (512) ---------------- */
  function fft512(re, im) {
    const n = 512;
    // bit reversal
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ur = re[i + k], ui = im[i + k];
          const xr = re[i + k + len / 2], xi = im[i + k + len / 2];
          const vr = xr * cr - xi * ci, vi = xr * ci + xi * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
          const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }

  /* ---------------- kaldi fbank 预计算 ---------------- */
  const WIN = new Float64Array(FL);
  for (let j = 0; j < FL; j++) WIN[j] = Math.pow(0.5 - 0.5 * Math.cos(2 * Math.PI * j / (FL - 1)), 0.85);
  const MELBANK = new Float32Array(80 * 256);
  (function () {
    const melf = hz => 1127.0 * Math.log(1.0 + hz / 700.0);
    const centers = [];
    for (let m = 0; m < 82; m++) centers.push(melf(20.0) + (melf(8000.0) - melf(20.0)) * m / 81);
    const fftmel = [];
    for (let k = 0; k < 256; k++) fftmel.push(melf(k * 16000.0 / NFFT));
    for (let m = 0; m < 80; m++) {
      const l = centers[m], c = centers[m + 1], r = centers[m + 2];
      for (let k = 0; k < 256; k++) {
        const v = Math.min((fftmel[k] - l) / (c - l), (r - fftmel[k]) / (r - c));
        MELBANK[m * 256 + k] = v > 0 ? v : 0;
      }
    }
  })();
  const FB_EPS = 1.1920928955078125e-7; // float32 eps
  const _re = new Float64Array(NFFT), _im = new Float64Array(NFFT), _pow = new Float64Array(256);
  /** pcm: Float32Array(-1..1) 16k；off: 帧起始采样；out: Float32Array(80) */
  function fbankFrame(pcm, off, out) {
    const x = new Float64Array(FL);
    const k = INT16_SCALE * 32768.0;
    let mean = 0;
    for (let j = 0; j < FL; j++) { x[j] = pcm[off + j] * k; mean += x[j]; }
    mean /= FL;
    let prev = 0;
    for (let j = 0; j < FL; j++) {
      const v = x[j] - mean;
      const y = j === 0 ? v - 0.97 * v : v - 0.97 * prev;
      prev = v;
      _re[j] = y * WIN[j]; _im[j] = 0;
    }
    for (let j = FL; j < NFFT; j++) { _re[j] = 0; _im[j] = 0; }
    fft512(_re, _im);
    for (let b = 0; b < 256; b++) _pow[b] = _re[b] * _re[b] + _im[b] * _im[b];
    for (let m = 0; m < 80; m++) {
      let s = 0; const base = m * 256;
      for (let b = 0; b < 256; b++) s += _pow[b] * MELBANK[base + b];
      out[m] = s > FB_EPS ? Math.log(s) : Math.log(FB_EPS);
    }
  }

  /* ---------------- ISTFT 帧（n_fft 640, hop 160, periodic Hann） ---------------- */
  const NNN = 640, HOP = 160;
  const WIN64 = new Float64Array(NNN);
  for (let n = 0; n < NNN; n++) WIN64[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / NNN);
  const COS_T = new Float64Array(NNN), SIN_T = new Float64Array(NNN);
  for (let k = 0; k < NNN; k++) { COS_T[k] = Math.cos(2 * Math.PI * k / NNN); SIN_T[k] = Math.sin(2 * Math.PI * k / NNN); }
  /** 由帧频谱(321 bins) 计算时域加窗帧(640)：irfft(spec,640)*win，写入 out*/
  function istftFrame(reBin, imBin, binStride, frameCol, out) {
    // x[n] = 1/640 * ( X0 + 2 Σ_{b=1..319} Re(Xb e^{i2πbn/640}) + Re(X320 e^{iπn}) )
    for (let n = 0; n < NNN; n++) {
      let s = reBin[frameCol] + reBin[320 * binStride + frameCol] * (n & 1 ? -1 : 1);
      let acc = 0;
      for (let b = 1; b < 320; b++) {
        const idx = (b * n) % NNN;
        acc += reBin[b * binStride + frameCol] * COS_T[idx] - imBin[b * binStride + frameCol] * SIN_T[idx];
      }
      s += 2 * acc;
      out[n] = (s / NNN) * WIN64[n];
    }
  }

  /* ---------------- 随机数 ---------------- */
  function mulberry32(a) {
    return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  function makeRng(seed) {
    const r = mulberry32(seed >>> 0); let spare = null;
    return function () {
      if (spare !== null) { const v = spare; spare = null; return v; }
      let u = 0, v = 0;
      while (u === 0) u = r();
      v = r();
      const m = Math.sqrt(-2 * Math.log(u));
      spare = m * Math.sin(2 * Math.PI * v);
      return m * Math.cos(2 * Math.PI * v);
    };
  }

  class GrowF32 {
    constructor(n) { this.a = new Float32Array(n || 4096); this.n = 0; }
    ensure(k) { if (this.n + k > this.a.length) { let c = this.a.length * 2; while (c < this.n + k) c *= 2; const b = new Float32Array(c); b.set(this.a.subarray(0, this.n)); this.a = b; } }
    push(v) { this.ensure(1); this.a[this.n++] = v; }
    append(arr) { this.ensure(arr.length); this.a.set(arr, this.n); this.n += arr.length; }
  }
  class GrowF64 {
    constructor(n) { this.a = new Float64Array(n || 8192); this.n = 0; }
    ensure(k) { if (this.n + k > this.a.length) { let c = this.a.length * 2; while (c < this.n + k) c *= 2; const b = new Float64Array(c); b.set(this.a.subarray(0, this.n)); this.a = b; } }
  }

  const PRESET = { content: 'content_160ms', dit: 'dit_120ms', window: 19, stride: 16, offsetInit: 8, offsetStep: 4, chunk: 12, block: 4, steps: 3 };
  // 流式 vocoder 参数
  const V_CTX = 24, V_R = 12; // 左上下文 24 帧，右保护 12 帧

  class MeanVC2Stream {
    /** sessions: {content, dit, vocoder}; spk: Float32Array(256); opts:{seed, threads} */
    constructor(ort, sessions, spk, opts) {
      this.ort = ort; this.s = sessions; this.spk = spk; this.c = PRESET;
      // 本地服务器：steps 可配（默认 3；CPU 慢机可降到 1 换取速度，音色略糙）
      this.steps = Math.max(1, Math.min(4, (opts && opts.steps) ? (opts.steps | 0) : 3));
      this.ts = new Float32Array(this.steps + 1);
      for (let i = 0; i <= this.steps; i++) this.ts[i] = 1.0 - i / this.steps;
      this.rng = makeRng(opts && opts.seed !== undefined ? opts.seed : 12345);
      this.onOutput = (opts && opts.onOutput) || null;
      // 输入
      this.pcm = new GrowF32(16000 * 12);
      this.nFrames = 0; this.fb = []; // 每个 fbank 帧 Float32Array(80)
      // content 状态
      this.att = null; this.cnn = null; this.attDims = [6, 4, 8, 128]; this.cnnDims = [6, 1, 256, 8];
      this.nContent = 0; this.rows = []; this.rowsEmitted = 0;
      this.cond = new GrowF32(256 * 256); this.condCount = 0;
      // dit 状态
      this.ditIndex = 0; this.kCache = null; this.vCache = null; this.kDims = [4, 1, 2, 0, 64];
      this.mel = new GrowF32(80 * 256); this.melCount = 0;
      // vocoder 状态
      this.vNext = 0; this.y = new GrowF64(); this.env = new GrowF64();
      this.framesDone = 0;
      this.finished = false;
    }

    /* 送入任意长度 16k 采样（float -1..1），异步跑所有可跑的步骤 */
    async pushPcm(samples) {
      this.pcm.append(samples);
      const need = this.nFrames * FS + FL;
      let added = 0;
      while (this.nFrames * FS + FL <= this.pcm.n) {
        const out = new Float32Array(80);
        fbankFrame(this.pcm.a, this.nFrames * FS, out);
        this.fb.push(out); this.nFrames++;
      }
      await this._pump();
    }

    async _pump() {
      const c = this.c;
      // content：每来 16 帧新 fbank 就能多跑一次（窗口 19 帧，偏移 8 起步长 4）
      while ((this.nContent * c.stride + c.window) <= this.nFrames) {
        const i = this.nContent * c.stride;
        const fbank = new Float32Array(1 * c.window * 80);
        for (let k = 0; k < c.window; k++) fbank.set(this.fb[i + k], k * 80);
        if (!this.att) { this.att = new this.ort.Tensor('float32', new Float32Array(6 * 4 * 8 * 128), this.attDims); this.cnn = new this.ort.Tensor('float32', new Float32Array(6 * 1 * 256 * 8), this.cnnDims); }
        const feeds = {
          fbank: new this.ort.Tensor('float32', fbank, [1, c.window, 80]),
          offset: new this.ort.Tensor('int64', BigInt64Array.from([BigInt(c.offsetInit + c.offsetStep * this.nContent)]), []),
          att_cache: this.att, cnn_cache: this.cnn,
        };
        const out = await this.s.content.run(feeds);
        this.att = out.att_cache_out; this.cnn = out.cnn_cache_out;
        const bn = out.bn.data; // [1,4,256]
        for (let r = 0; r < 4; r++) this.rows.push(bn.slice(r * 256, r * 256 + 256));
        this.nContent++;
        this._emitCond();
      }
      // DiT：每次需要 12*i+16 帧 cond（块 12 + 前瞻 4）
      while (true) {
        const start = this.ditIndex * c.chunk;
        const need = start + c.chunk + c.block;
        if (this.condCount < need) break;
        await this._ditChunk(start, start + c.chunk + c.block, c.chunk);
      }
      await this._vocPump(false);
    }

    _emitCond() {
      // 行对 (m, m+1) → 4 帧：(1-j/4)*r_m + (j/4)*r_{m+1}
      while (this.rowsEmitted + 1 < this.rows.length) {
        const m = this.rowsEmitted, a = this.rows[m], b = this.rows[m + 1];
        this.cond.ensure(4 * 256);
        for (let j = 0; j < 4; j++) {
          const w = j / 4, w0 = 1 - w, base = this.cond.n;
          for (let k = 0; k < 256; k++) this.cond.a[base + k] = a[k] * w0 + b[k] * w;
          this.cond.n += 256;
        }
        this.rowsEmitted++;
      }
      this.condCount = this.cond.n / 256;
    }

    async _ditChunk(start, end, emitN) {
      const c = this.c, ort = this.ort, L = end - start;
      const x = new Float32Array(L * 80);
      for (let i = 0; i < x.length; i++) x[i] = this.rng();
      const cond = new Float32Array(L * 256);
      cond.set(this.cond.a.subarray(start * 256, end * 256));
      const ts = this.ts;
      let kc = this.kCache, vc = this.vCache;
      if (!kc) { kc = new ort.Tensor('float32', new Float32Array(0), this.kDims); vc = new ort.Tensor('float32', new Float32Array(0), this.kDims); }
      let cur = x, nkc = null, nvc = null;
      for (let i = 0; i < this.steps; i++) {
        // 同一块内 3 步都使用进入本块时的 KV cache（与 pipeline.py 一致），最后一步的输出留给下一块
        const out = await this.s.dit.run({
          x: new ort.Tensor('float32', cur, [1, L, 80]),
          t: new ort.Tensor('float32', Float32Array.from([ts[i]]), [1]),
          r: new ort.Tensor('float32', Float32Array.from([ts[i + 1]]), [1]),
          cond: new ort.Tensor('float32', cond, [1, L, 256]),
          spk: this.spkTensor || (this.spkTensor = new ort.Tensor('float32', this.spk, [1, 256])),
          offset: new ort.Tensor('int64', BigInt64Array.from([BigInt(start)]), []),
          k_cache: kc, v_cache: vc,
        });
        const u = out.u.data, step = ts[i] - ts[i + 1];
        const nx = new Float32Array(L * 80);
        for (let j = 0; j < nx.length; j++) nx[j] = cur[j] - step * u[j];
        cur = nx; nkc = out.k_cache_out; nvc = out.v_cache_out;
      }
      this.kCache = nkc; this.vCache = nvc;
      // 输出前 emitN 帧： mel = (x+1)/2
      this.mel.ensure(emitN * 80);
      for (let f = 0; f < emitN; f++) {
        const base = this.mel.n;
        for (let ch = 0; ch < 80; ch++) this.mel.a[base + ch] = (cur[f * 80 + ch] + 1) * 0.5;
        this.mel.n += 80;
      }
      this.melCount = this.mel.n / 80;
      this.ditIndex++;
    }

    /* 运行 vocoder 窗口 [w0,w1)，把其中 [from,to) 帧叠加进 y/env 并输出 */
    async _vocRun(w0, w1, from, to) {
      const T = w1 - w0;
      const mel = new Float32Array(80 * T); // [1,80,T]
      for (let t = 0; t < T; t++) {
        const src = (w0 + t) * 80;
        for (let ch = 0; ch < 80; ch++) mel[ch * T + t] = this.mel.a[src + ch];
      }
      const out = await this.s.vocoder.run({ mel: new this.ort.Tensor('float32', mel, [1, 80, T]) });
      const re = out.real.data, im = out.imag.data; // [321, T] row-major
      const fr = new Float64Array(NNN);
      for (let f = from; f < to; f++) {
        const col = f - w0;
        istftFrame(re, im, T, col, fr);
        this._addFrame(f, fr);
      }
    }

    _addFrame(f, fr) {
      const pos = f * HOP, end = pos + NNN;
      if (this.y.a.length < end) { let c = this.y.a.length; while (c < end) c *= 2; const b = new Float64Array(c); b.set(this.y.a); this.y.a = b; }
      if (this.env.a.length < end) { let c = this.env.a.length; while (c < end) c *= 2; const b = new Float64Array(c); b.set(this.env.a); this.env.a = b; }
      if (end > this.y.n) this.y.n = end; if (end > this.env.n) this.env.n = end;
      for (let n = 0; n < NNN; n++) { this.y.a[pos + n] += fr[n]; this.env.a[pos + n] += WIN64[n] * WIN64[n]; }
      // 帧 f 处理完后，全局采样 [f*160,(f+1)*160) 已收齐全部贡献；输出下标从 320 起算
      this.framesDone = f + 1;
      if (f >= 2) this._emitSamples(f * HOP, (f + 1) * HOP);
    }
    _emitSamples(a, b) {
      const out = new Float32Array(b - a);
      for (let i = a; i < b; i++) { const e = this.env.a[i]; out[i - a] = e > 1e-8 ? this.y.a[i] / e : 0; }
      if (this.onOutput) this.onOutput(out);
    }

    async _vocPump(flush) {
      const T = this.melCount;
      const target = flush ? T : Math.max(0, T - V_R);
      if (target <= this.vNext) return;
      const w0 = Math.max(0, this.vNext - V_CTX);
      // 非 flush：窗口右端就到 T（含 R 帧右上下文）；flush：处理全部剩余
      await this._vocRun(w0, T, this.vNext, target);
      this.vNext = target;
    }

    /** 结束：补齐剩余 DiT 块，flush vocoder，输出尾部最后 160 采样 */
    async flush() {
      if (this.finished) return; this.finished = true;
      const c = this.c;
      // 剩余 cond（rows 中最后一对未成对的还不算）按离线规则截断块
      while (this.ditIndex * c.chunk < this.condCount) {
        const start = this.ditIndex * c.chunk;
        const mid = Math.min(start + c.chunk, this.condCount);
        const end = Math.min(mid + c.block, this.condCount);
        await this._ditChunk(start, end, mid - start);
      }
      await this._vocPump(true);
      // 尾部：最后一帧处理完后，还可结算 [T*160,(T+1)*160)
      const T = this.melCount;
      if (T >= 1) this._emitSamples(T * HOP, (T + 1) * HOP);
    }
  }

  const api = { SR, fbankFrame, istftFrame, MeanVC2Stream, makeRng, fft512 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.MV2 = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);