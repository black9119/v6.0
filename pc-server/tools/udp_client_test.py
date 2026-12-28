#!/usr/bin/env python3
"""本地变声服务器 UDP 测试客户端（不依赖手机，用来在 PC 上自测链路）。

把一段 16k 单声道 wav 当作手机麦克风输入：升到 48k，按 20ms 一包实时发给服务器，
同时收服务器回传的 48k PCM 存成 wav；打印 RTT / 收到多少包 / 端到端延迟。

  python3 tools/udp_client_test.py --wav test.wav --voice mv_yuqian --out out.wav
  python3 tools/udp_client_test.py --wav test.wav --mode bypass --out bypass.wav
"""
import argparse, json, socket, struct, threading, time, wave
import numpy as np

MAGIC = b'LSV1'
T_AUDIO, T_CTRL = 1, 2


def pkt(typ, payload, seq=0):
    return MAGIC + bytes([typ, 0, seq & 0xff, (seq >> 8) & 0xff]) + payload


def ctrl(obj):
    return pkt(T_CTRL, json.dumps(obj).encode('utf-8'))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--bind', default='', help='绑定的本地源 IP，模拟多台不同手机（如 127.0.0.2）')
    ap.add_argument('--port', type=int, default=9500)
    ap.add_argument('--wav', required=True)
    ap.add_argument('--voice', default='mv_yuqian')
    ap.add_argument('--mode', default='meanvc2')
    ap.add_argument('--out', default='out.wav')
    ap.add_argument('--speed', type=float, default=1.0, help='1.0=实时；0=不限速（离线测吞吐）')
    ap.add_argument('--tail', type=float, default=3.0, help='发完后等尾音秒数')
    a = ap.parse_args()

    # 读 16k int16 → 线性插值升 48k
    w = wave.open(a.wav, 'rb')
    assert w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2
    x16 = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    n48 = len(x16) * 3
    idx = np.arange(n48) / 3.0
    x48 = np.interp(idx, np.arange(len(x16)), x16)
    pcm48 = np.clip(x48 * 32767.0, -32768, 32767).astype(np.int16)

    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    if a.bind:
        s.bind((a.bind, 0))
    s.settimeout(0.5)
    addr = (a.host, a.port)
    s.sendto(ctrl({'cmd': 'hello', 'voice': a.voice, 't': time.time()}), addr)

    rx = []
    state = {'hello': None, 'pong': None, 'err': [], 'pkts': 0, 'first_rx': None}
    stop = threading.Event()

    def rx_loop():
        while not stop.is_set():
            try:
                data, _ = s.recvfrom(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if len(data) < 8 or data[:4] != MAGIC:
                continue
            typ = data[4]
            if typ == T_AUDIO:
                if state['first_rx'] is None:
                    state['first_rx'] = time.time()
                rx.append(np.frombuffer(data[8:], dtype=np.int16))
                state['pkts'] += 1
            elif typ == T_CTRL:
                try:
                    j = json.loads(data[8:].decode('utf-8'))
                except Exception:
                    continue
                t = j.get('type')
                if t == 'hello':
                    state['hello'] = j
                elif t == 'pong':
                    state['pong'] = j
                elif t in ('error',):
                    state['err'].append(j)
                    print('[ctrl error]', j)
                else:
                    print('[ctrl]', j)

    th = threading.Thread(target=rx_loop, daemon=True)
    th.start()

    # 等 hello ack
    t0 = time.time()
    while state['hello'] is None and time.time() - t0 < 5:
        time.sleep(0.05)
    print('hello:', state['hello'])
    if state['hello'] and a.mode != 'meanvc2':
        s.sendto(ctrl({'cmd': 'mode', 'mode': a.mode}), addr)
        time.sleep(0.3)
    # ping
    t_ping = time.time() * 1000.0
    s.sendto(ctrl({'cmd': 'ping', 't': t_ping}), addr)
    time.sleep(0.2)
    print('pong:', state['pong'])

    # 逐 20ms 发
    t_start = time.time()
    n_sent = 0
    for i in range(0, len(pcm48) - 959, 960):
        if a.speed > 0:
            target = t_start + (i / 48000.0) / a.speed
            dt = target - time.time()
            if dt > 0:
                time.sleep(dt)
        s.sendto(pkt(T_AUDIO, pcm48[i:i + 960].tobytes(), n_sent), addr)
        n_sent += 1
    t_sent_done = time.time()
    print(f'sent {n_sent} pkts ({len(pcm48)/48000:.2f}s) in {t_sent_done - t_start:.2f}s')
    time.sleep(a.tail)
    stop.set()
    s.close()
    th.join(timeout=1)
    if not rx:
        print('!! 没有收到任何音频回包')
        return
    out = np.concatenate(rx)
    print(f'rx {state["pkts"]} pkts, {len(out)/48000:.2f}s audio; first rx after {state["first_rx"]-t_start:.2f}s; errors={state["err"]}')
    # 存 48k wav
    ww = wave.open(a.out, 'wb')
    ww.setnchannels(1); ww.setsampwidth(2); ww.setframerate(48000)
    ww.writeframes(out.astype(np.int16).tobytes()); ww.close()
    rms = float(np.sqrt(np.mean((out.astype(np.float32) / 32768.0) ** 2)))
    print(f'saved {a.out}  rms={rms:.4f} peak={int(np.max(np.abs(out.astype(np.int32))))}')


if __name__ == '__main__':
    main()