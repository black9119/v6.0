# 本地服务器 v6.0 — 手机端 App 与 PC 端变声服务器

> 基于 5.0（`ios_voice_controller`）派生：保留 5.0 的音色表、VPIO 全双工音频引擎与 CI 打包方式；
> **把 MeanVC2 变声从手机端搬到同一 WiFi 下的 PC**，手机只负责采集、发送、回放。
> 独立 App「本地服务器」（Bundle ID `com.example.iosVoiceCall.localServer`），可与 5.0 的「电话」App 同装。

## 它做什么

```
iPhone(本地服务器 App)                         PC（X202E / Windows，Node.js）
┌──────────────────────────┐   UDP 9500    ┌─────────────────────────────────────┐
│ VPIO 采集 48k float       │ ──20ms 包──▶  │ 48k→16k → MeanVC2 流式变声(ONNX CPU) │
│  → 16k int16 → UDP       │               │  → 16k→48k → UDP                    │
│ 抖动缓冲 → VPIO 回放      │ ◀──20ms 包──  │   （或 --bypass 原声直传）           │
└──────────────────────────┘               └─────────────────────────────────────┘
```

- 按住说话：手机采集 → PC 变声 → 手机听筒/耳机实时回放（单机闭环，验证 PC 变声服务器）
- 可选「直通测试」：服务器原样回传，先确认麦克风 / WiFi / 回放链路
- 音色热切换（24 个 MeanVC2 音色）、监听音量、免提、RTT / 丢包 / 欠载 / 服务器 RTF 实时显示

## 目录

| 路径 | 说明 |
|---|---|
| `lib/main.dart` | 「本地服务器」App 单页界面（Flutter，深色） |
| `lib/voices.dart` | 24 个音色 id/中文名（与 5.0 一致） |
| `plugins/rb_lan/` | 原生插件：`RbVpioEngine`（复用 5.0 的 VPIO 引擎）+ `RbLanClient`（UDP/抖动缓冲/统计）+ `RbLanPlugin`（MethodChannel `rb_lan`） |
| `pc-server/` | PC 端 Node 服务器：`server.js`、`mv2_engine.js`（MeanVC2 流式引擎，来自 `meanvc2/js`，增加 `--steps`）、`models/`（3 个 ONNX + 24 个 `spk_*.f32`） |
| `pc-server/PROTOCOL.md` | UDP 协议（`LSV1` 包头 / 音频帧 / JSON 控制指令） |
| `.github/workflows/build-ios.yml` | CI：手动触发 → `本地服务器.ipa`（未签名，自签安装） |

## 快速开始（晚上测试）

### 1. PC 端（X202E，Windows 10 LTSC）

解压 `本地服务器-PC端.zip` 到 `D:\本地变声服务器\`，双击 **`启动服务器.bat`**。
首次监听 Windows 会弹防火墙 → 点「允许访问」（专用网络）；若没弹，右键管理员运行 `放行防火墙.bat`。

窗口会显示：

```
本机局域网 IP：192.168.x.x
监听 UDP 0.0.0.0:9500   音色=mv_yuqian   steps=3   threads=4
可用音色(24)：chenzhen dongqing ...
服务器已就绪，等手机连接（手机 App 里填 192.168.x.x:9500）
```

放行/直通脚本：
- `启动服务器-直通.bat`：`--bypass`，**不加载模型**，原声直传——只验证手机↔PC 链路是否通
- `启动服务器-快速1步.bat`：`--steps 1`，DiT 只跑 1 步，速度约为默认 3 步的 1.6 倍，音色略糙
- 自定义：`runtime\node.exe server.js --port 9500 --steps 2 --threads 4 --voice mv_gdq`

### 2. 手机端

用和 5.0 相同的方法自签安装 `本地服务器.ipa`（Sideloadly / 爱思助手）。安装后桌面图标名 **本地服务器**，与「电话」App 不冲突。

1. 手机与 PC 连**同一个 WiFi**（能用 5G 频段优先）
2. 打开「本地服务器」→ 填 PC 的 IP 和端口 9500 → **连接服务器**
   - 首次会弹「麦克风」权限 → 允许
   - 首次连接会弹「本地网络」权限（iOS 14+）→ **允许**；如果误点了不允许：系统设置 → 隐私与安全性 → 本地网络 → 打开「本地服务器」
3. 日志出现「服务器握手成功」→ **戴上耳机**（外放会啸叫）→ **按住说话**，松开后尾音会自动播完
4. 看「状态」卡片：
   - 链路 已连接 / RTT 十几~几十 ms → 网络正常
   - **RTF** = 服务器推理耗时 ÷ 音频时长；`<1` 才能实时，`≥1` 会断句（见下方性能说明）
   - 丢包 / 欠载：偶发 0 最好；欠载持续涨说明 WiFi 抖动或音量过大

## 性能说明（X202E 实测前请先看）

MeanVC2 流式变声是重计算：本仓库的 2 核云主机（现代 CPU）默认 3 步时 RTF ≈ 1.16~1.6，按 1 步 ≈ 0.71。
X202E 是 i3-2365M（Sandy Bridge 双核 1.4GHz，只有 AVX，4GB 内存），单核性能大约是上述云主机的 1/3~1/2，预计：

| 启动方式 | 预期 | 用途 |
|---|---|---|
| `--bypass` | RTF 0，实时 | **先跑这个**：确认手机→PC→手机链路、按键、回放全部正常 |
| `--steps 1` | 可能 RTF 1.5~3 | 能听到变声但会断续/延迟变大（服务器自动丢弃积压，保持延迟上限 `--max-lag 0.8s`） |
| 默认 3 步 | 可能 RTF 3~5 | 不推荐在 X202E 上实时用；可离线听效果 |

结论：**X202E 能跑通链路和逻辑，但大概率带不动 3 步实时变声**；真要实时变声，把这套 `pc-server` 原样拷到 RTX2060 那台 PC 上跑即可（`--threads 4` 或加 GPU EP 后续再说），协议完全一致。

## 5.0 → 6.0 改了什么

- 去掉 `zego_express_engine`、`audioplayers`、`url_launcher`、`flutter_slidable`、`intl`、`cupertino_icons` 依赖
- 去掉 `plugins/rb_voice`（端侧 ONNX Runtime + MeanVC2 C++ 推理，约 46MB xcframework）与 `assets/meanvc2`（模型移到 `pc-server/models/`）
- 去掉 5.0 的拨号/通话/通讯录界面（历史仍在 git 里），换成单页「本地服务器」
- 新增 `plugins/rb_lan`：复用 `RbVpioEngine`（VoiceProcessingIO 全双工），新增 UDP 收发、48k→16k 抽取、16k 抖动缓冲、ping/RTT、丢包/欠载统计
- 新增 `pc-server/`：Node UDP 服务器 + MeanVC2 流式推理（onnxruntime-node CPU）
- `Info.plist`：显示名/包名 `本地服务器`，Bundle ID 加 `.localServer` 后缀，后台模式 `audio`
- CI 产物改名 `本地服务器.ipa`

## 构建

- 手机端：推送后到 GitHub Actions 手动跑 `Manual Build Unsigned IPA - 本地服务器 v6.0`，下载 artifact `local-server-v600-ipa`（未签名）
- PC 端：见 `pc-server/README.md`（`npm install` 后 `node server.js`；Windows 免安装包已附带 `runtime\node.exe` 和 win32 版 onnxruntime-node）

## 已知限制（今晚验证版）

- 单机闭环：不做手机 A↔B 通话中转，也不接入 5.0 的 Zego 通话链路（验证 PC 变声服务器后再做 7.0 集成）
- 每次「按住说话」会通知服务器 `reset` 重建流状态，句间会有约 0.5~0.8 秒起播延迟（等 180ms 预缓冲 + 首块推理）
- 服务器流式引擎的 KV/缓存数组不回收，单会话连续跑几十分钟内存会涨；重新连接或重启服务器即可
- X202E 上没有实测过真实实时变声（见性能说明）