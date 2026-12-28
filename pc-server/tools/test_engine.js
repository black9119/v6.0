const fs = require('fs');
const path = require('path');
const ort = require('onnxruntime-node');
const { MeanVC2Stream } = require('/home/user/v6work/pc-server/mv2_engine.js');
(async () => {
  const dir = '/home/user/v6work/pc-server/models';
  const t0 = Date.now();
  const so = { intraOpNumThreads: 2, interOpNumThreads: 1 };
  const sessions = {
    content: await ort.InferenceSession.create(path.join(dir, 'content_160ms.onnx'), so),
    dit: await ort.InferenceSession.create(path.join(dir, 'dit_120ms.onnx'), so),
    vocoder: await ort.InferenceSession.create(path.join(dir, 'vocoder.onnx'), so),
  };
  console.log('models loaded in', Date.now() - t0, 'ms');
  const spkBuf = fs.readFileSync(path.join(dir, 'spk_yuqian.f32'));
  const spk = new Float32Array(spkBuf.buffer, spkBuf.byteOffset, 256).slice();
  const out = [];
  const engine = new MeanVC2Stream(ort, sessions, spk, { steps: parseInt(process.env.STEPS || '3', 10), seed: 12345, onOutput: (s) => { out.push(Buffer.from(s.buffer, s.byteOffset, s.byteLength)); } });
  const wav = fs.readFileSync('/home/user/ai_lab/data/src_8s.wav');
  const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) / 2);
  const t1 = Date.now();
  let maxMs = 0;
  for (let i = 0; i + 320 <= pcm.length; i += 320) {
    const f = new Float32Array(320);
    for (let j = 0; j < 320; j++) f[j] = pcm[i + j] / 32768;
    const a = Date.now();
    await engine.pushPcm(f);
    const d = Date.now() - a;
    if (d > maxMs) maxMs = d;
  }
  const t2 = Date.now();
  await engine.flush();
  const t3 = Date.now();
  const buf = Buffer.concat(out);
  const outI16 = new Int16Array(buf.length / 4);
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  for (let i = 0; i < f32.length; i++) outI16[i] = Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32767)));
  fs.writeFileSync('/tmp/out_test.raw', Buffer.from(outI16.buffer));
  console.log('audio sec', (pcm.length / 16000).toFixed(2), 'push total ms', t2 - t1, 'flush ms', t3 - t2, 'out samples', outI16.length, 'RTF(audio/realtime)', ((t2 - t1) / 1000 / (pcm.length / 16000)).toFixed(2), 'maxPushMs', maxMs);
})();
