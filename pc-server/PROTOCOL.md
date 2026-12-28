# 本地服务器 UDP 协议（LSV1）

手机（`plugins/rb_lan/ios/Classes/RbLanClient.m`）与 PC（`server.js`）共用，默认 **UDP 9500**。
一个 UDP 五元组 = 一个会话；服务器按来源 `IP:端口` 区分手机。

## 包头（8 字节，小端）

| 偏移 | 长度 | 值 |
|---|---|---|
| 0 | 3 | ASCII `LSV` |
| 3 | 1 | 版本 `1`（`0x31`） |
| 4 | 1 | 类型：`1`=AUDIO，`2`=CTRL(JSON) |
| 5 | 1 | 保留 0 |
| 6 | 2 | 序号 `uint16 LE`（AUDIO 用：手机上行自增；服务器下行自增，用于丢包统计） |

## AUDIO（类型 1）

- 负载：单声道 **PCM int16 LE，48000 Hz**，固定 **960 样本 = 20 ms = 1920 字节**（包长 1928）
- 手机 → 服务器：仅「按住说话」期间发送；`reset` 后重新开始
- 服务器 → 手机：变声后的 48k PCM。`meanvc2` 模式下引擎每 120 ms 吐一批，服务器立刻按 20 ms 一包连续发出；手机侧靠抖动缓冲平滑

## CTRL（类型 2）

负载为 UTF-8 JSON，手机 → 服务器 `{"cmd": ...}`，服务器 → 手机 `{"type": ...}`。

### 手机 → 服务器

| cmd | 参数 | 说明 |
|---|---|---|
| `hello` | `voice`, `mode`（`meanvc2`/`bypass`） | 建会话（或更新）并取回 hello ack |
| `voice` | `id`（如 `mv_yuqian`） | 热切音色：flush 旧流 → 用新 spk 重建流 |
| `mode` | `mode`：`meanvc2` / `bypass` | 切变声 / 原声直通 |
| `reset` | — | flush 旧流尾音 → 清空队列 → 重建流（每次按下说话时发） |
| `ping` | `t`：手机毫秒时间 | RTT 测量 |
| `bye` | — | 结束会话 |

### 服务器 → 手机

| type | 字段 | 说明 |
|---|---|---|
| `hello` | `ok`, `sr`, `voice`, `mode`, `steps`, `rtf`, `voices[]`, `models`, `bypassOnly` | hello 应答 |
| `voice` | `ok`, `voice`, 失败带 `error` | 音色切换结果 |
| `mode` | `ok`, `mode`, 失败带 `error` | 模式切换结果 |
| `reset` | `ok` | reset 完成 |
| `pong` | `t`（原样回传） | 手机算 `now - t` = RTT |
| `stats` | `rtf`, `lagMs`, `droppedMs`, `mode`, `voice` | 每秒一次；手机界面「RTF」显示的就是它 |
| `error` | `msg` | 错误提示 |
| `status` | `msg` | 进度提示（如「模型加载中…」） |

## 服务器参数

```
node server.js [--port 9500] [--host 0.0.0.0] [--models ./models]
               [--voice mv_yuqian] [--steps 3] [--threads N]
               [--bypass] [--max-lag 0.8]
```

- `--bypass`：不加载模型，AUDIO 原样回传（纯链路测试）
- `--steps 1..4`：DiT 步数，默认 3；慢机用 1
- `--max-lag`：输入积压上限（秒），超过丢弃最旧块保延迟，丢帧计入 `droppedMs`

## 测试工具

不接手机也能自测（Linux / macOS / Windows 均可，python3 + numpy）：

```bash
# 终端 A
node server.js --port 9511 --steps 1
# 终端 B：把 16k 单声道 wav 当作手机麦克风实时发过去，回传存 out.wav
python3 tools/udp_client_test.py --port 9511 --wav test16k.wav --voice mv_yuqian --out out.wav
python3 tools/udp_client_test.py --port 9511 --wav test16k.wav --mode bypass --out bypass.wav
```