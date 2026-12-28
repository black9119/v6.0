'use strict';
/**
 * 引擎池：ONNX 模型只加载一次，音频流状态（KV cache / 缓存）按会话独立。
 *
 * 为什么这样设计（扩容关键）：
 *   - 三个 ONNX 会话（content / dit / vocoder）是**只读的**，所有会话共享同一份，
 *     显存/内存不随并发数线性增长，从 1 路到 N 路只多出每路几百 KB 的流状态。
 *   - 每路会话各建一个 MeanVC2Stream，互不串音。
 *   - 推理线程数由 ORT 内部线程池统一管理（--threads），并发会话在事件循环上排队执行，
 *     不会把 CPU 线程数乘出 N 倍。
 *   - 面板上的「理论可承载路数 = 1 / RTF」就是按这个模型算的。
 */

const fs = require('fs');
const path = require('path');

class EnginePool {
  constructor(opts) {
    this.modelDir = opts.modelDir;
    this.steps = opts.steps;
    this.threads = opts.threads;
    this.ort = null;
    this.sessions = null;
    this.MeanVC2Stream = null;
    this.loaded = false;
    this.loading = null;
    this.loadError = null;
    this.loadMs = 0;
    this.voices = [];
    this.spkCache = new Map();
    this.streamCount = 0; // 历史创建的流数量，用于观察是否泄漏
  }

  /** ["mv_yuqian", ...]，来自 models/spk_<短名>.f32 */
  listVoices() {
    let files = [];
    try { files = fs.readdirSync(this.modelDir); } catch (_) {}
    this.voices = files.filter((f) => /^spk_.+\.f32$/.test(f))
      .map((f) => 'mv_' + f.slice(4, -4))
      .sort();
    return this.voices;
  }

  hasVoice(id) {
    return /^mv_[a-z0-9_]+$/.test(id) && fs.existsSync(path.join(this.modelDir, 'spk_' + id.slice(3) + '.f32'));
  }

  loadSpk(voiceId) {
    if (this.spkCache.has(voiceId)) return this.spkCache.get(voiceId);
    if (!this.hasVoice(voiceId)) return null;
    const p = path.join(this.modelDir, 'spk_' + voiceId.slice(3) + '.f32');
    const buf = fs.readFileSync(p);
    if (buf.length !== 1024) return null;
    const arr = new Float32Array(256);
    for (let i = 0; i < 256; i++) arr[i] = buf.readFloatLE(i * 4);
    this.spkCache.set(voiceId, arr);
    return arr;
  }

  load() {
    if (this.loaded) return Promise.resolve();
    if (!this.loading) this.loading = this._load();
    return this.loading;
  }

  async _load() {
    const t0 = Date.now();
    this.ort = require('onnxruntime-node');
    this.MeanVC2Stream = require('../mv2_engine.js').MeanVC2Stream;
    const so = { intraOpNumThreads: this.threads, interOpNumThreads: 1 };
    this.sessions = {
      content: await this.ort.InferenceSession.create(path.join(this.modelDir, 'content_160ms.onnx'), so),
      dit: await this.ort.InferenceSession.create(path.join(this.modelDir, 'dit_120ms.onnx'), so),
      vocoder: await this.ort.InferenceSession.create(path.join(this.modelDir, 'vocoder.onnx'), so),
    };
    this.loaded = true;
    this.loadMs = Date.now() - t0;
    this.listVoices();
    return this.loadMs;
  }

  /** 新建一路流状态（不加载模型）。 */
  createStream(voiceId, onOutput, seed) {
    const spk = this.loadSpk(voiceId);
    if (!spk) throw new Error('音色不存在: ' + voiceId);
    if (!this.loaded) throw new Error('模型未加载');
    this.streamCount++;
    return new this.MeanVC2Stream(this.ort, this.sessions, spk, {
      steps: this.steps,
      seed: seed === undefined ? ((Math.random() * 0x7fffffff) | 0) : seed,
      onOutput,
    });
  }

  info() {
    return {
      loaded: this.loaded,
      loading: !!this.loading && !this.loaded,
      error: this.loadError,
      loadMs: this.loadMs,
      steps: this.steps,
      threads: this.threads,
      voices: this.voices.length,
      streams: this.streamCount,
      modelDir: this.modelDir,
    };
  }
}

module.exports = { EnginePool };
