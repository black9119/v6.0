# pc-server — 本地变声服务器（PC 端）

Node.js + onnxruntime-node（CPU）实现的 UDP 变声服务。手机 App「本地服务器」把 48k PCM 发过来，
这里做 48k→16k → MeanVC2 流式变声 → 16k→48k 再发回手机。

## 文件

| 文件 | 说明 |
|---|---|
| `server.js` | UDP 服务 + 会话 + 重采样 + 调度/统计 |
| `mv2_engine.js` | MeanVC2 流式引擎（来源 `meanvc2/js/mv2_engine.js`，浏览器/Node 共用；新增 `opts.steps`） |
| `models/` | `content_160ms.onnx`（75MB）、`dit_120ms.onnx`（18MB）、`vocoder.onnx`（8.5MB）、24 个 `spk_*.f32` |
| `PROTOCOL.md` | UDP 协议说明 |
| `tools/udp_client_test.py` | PC 上自测：把 16k wav 当手机麦克风发过去，回传存 wav |
| `tools/test_engine.js` | 离线引擎测速（不经过网络） |
| `启动服务器.bat` 等 | Windows 启动脚本 |

## 运行

**Windows 免安装包**（`本地服务器-PC端.zip`）已带 `runtime\node.exe` 和 win32 版 `node_modules`：

```
双击 启动服务器.bat            # 默认：9500 端口，mv_yuqian，3 步 DiT
双击 启动服务器-直通.bat       # --bypass：不加载模型，原声回传（先测这个）
双击 启动服务器-快速1步.bat    # --steps 1：慢机器加速
```

**自己装 Node 也行**（Node 18+）：

```bash
cd pc-server
npm install            # 只装 onnxruntime-node
node server.js
```

## 参数

```
--port 9500        监听端口
--voice mv_yuqian  默认音色（手机可在 App 里热切）
--steps 3          DiT 步数 1..4；1 最快、音色略糙
--threads N        ONNX Runtime intra-op 线程数（默认 min(4, 核数)）
--bypass           不加载模型，只做原声直传
--max-lag 0.8      输入积压上限（秒），超了丢最旧
```

## 自测（不用手机）

```bash
# 1) 引擎离线测速
node tools/test_engine.js                     # STEPS=1 node tools/test_engine.js

# 2) UDP 全链路自测（另开终端跑 server.js）
python3 tools/udp_client_test.py --wav test16k.wav --voice mv_yuqian --out out48k.wav
```

## 选 Windows 便携包说明

- `runtime\node.exe`：Node.js Windows x64 便携版
- `node_modules\onnxruntime-node`：已裁剪为只剩 `win32/x64` 原生库（~137MB）
- 其它平台目录（darwin/linux32/linux64/arm64）不在包里；Linux 上开发请自行 `npm install`
- 模型 100MB+，全部在 `models/`，跟仓库走

## 已知限制

- 单进程单线程事件循环；1 台手机够用，多手机并发会排队（每会话独立引擎状态，互不串音）
- `mv2_engine.js` 的缓存数组不回收，长时间单会话内存会涨、KV 注意力越来越慢；重连或重启服务器即可
- 不做 GPU EP（X202E 无独显）；RTX2060 机器上后续可把 `executionProviders` 换成 CUDA/DML