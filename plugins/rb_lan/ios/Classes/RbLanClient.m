//
//  RbLanClient.m
//  rb_lan (v6.0 本地服务器)
//
//  与 pc-server/server.js 配套：UDP + "LSV1" 包头，48k int16 单声道 PCM，20ms 一包。
//

#import "RbLanClient.h"
#import "RbVpioEngine.h"

#import <arpa/inet.h>
#import <dispatch/dispatch.h>
#import <fcntl.h>
#import <math.h>
#import <netdb.h>
#import <string.h>
#import <sys/socket.h>
#import <time.h>
#import <unistd.h>

enum {
  kResTaps = 96,
  kRxCap = 96000, // 2 秒 @48k float
  kTxCap = 48000, // 1 秒 @48k int16
  kFrame48 = 960, // 20 ms
  kFrame16 = 320, // 20 ms
};
static const float kResFc = 0.16f;

static const uint8_t kMagic[4] = {'L', 'S', 'V', '1'};
static const uint8_t kTypeAudio = 1;
static const uint8_t kTypeCtrl = 2;

@implementation RbLanClient {
  RbVpioEngine *_engine;
  int _fd;
  double _sampleRate;
  BOOL _running;

  dispatch_queue_t _txQueue;
  dispatch_queue_t _rxQueue;
  dispatch_queue_t _ctlQueue;
  dispatch_source_t _txTimer;
  dispatch_source_t _rxSrc;

  // 48k→16k 抽取（只在采集实时线程用）
  float _lp[kResTaps];
  float _dsHist[kResTaps];
  int _dsPos;
  int _dsPhase;

  // 上行：采集实时线程写，_txQueue 读
  int16_t _txRing[kTxCap];
  volatile int32_t _txR;
  volatile int32_t _txW;

  // 下行：_rxQueue 写，VPIO render 实时线程读
  float _rxRing[kRxCap];
  volatile int32_t _rxR;
  volatile int32_t _rxW;
  volatile int _playing;
  volatile int32_t _prefill;

  volatile int _talking;
  volatile float _gain;
  BOOL _speakerWanted;
  NSString *_voice;
  NSString *_mode;

  // 统计（跨线程读写，容忍偶发错位）
  volatile int32_t _txPkts;
  volatile int32_t _rxPkts;
  volatile int32_t _lostPkts;
  volatile int32_t _underruns;
  volatile int32_t _rxDropped;
  volatile int32_t _lastSeq;
  volatile double _rttMs;
  volatile double _srvRtf;
  uint64_t _tickCount;
  uint32_t _txSeq;
}

+ (instancetype)shared {
  static RbLanClient *inst;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ inst = [[RbLanClient alloc] init]; });
  return inst;
}

- (instancetype)init {
  self = [super init];
  if (self) {
    _fd = -1;
    _sampleRate = 48000.0;
    _gain = 1.0f;
    _prefill = 8640; // 180 ms @48k
    _lastSeq = -1;
    _voice = @"mv_yuqian";
    _mode = @"meanvc2";
    [self buildLowpass];
  }
  return self;
}

- (void)buildLowpass {
  const int M = (kResTaps - 1) / 2;
  double sum = 0.0;
  for (int k = 0; k < kResTaps; k++) {
    double x = (double)(k - M);
    double s = fabs(x) < 1e-9 ? 2.0 * kResFc : sin(2.0 * M_PI * kResFc * x) / (M_PI * x);
    double w = 0.42 - 0.5 * cos(2.0 * M_PI * k / (kResTaps - 1)) +
               0.08 * cos(4.0 * M_PI * k / (kResTaps - 1));
    _lp[k] = (float)(s * w);
    sum += _lp[k];
  }
  for (int k = 0; k < kResTaps; k++) _lp[k] = (float)(_lp[k] / sum);
}

- (BOOL)running { return _running; }

#pragma mark - 事件上抛

- (void)emit:(NSString *)type payload:(NSDictionary *)payload {
  void (^cb)(NSString *, NSDictionary *) = self.onEvent;
  if (!cb) return;
  dispatch_async(dispatch_get_main_queue(), ^{ cb(type, payload ?: @{}); });
}

static double rb_now_ms(void) {
  return (double)(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000000ULL);
}

#pragma mark - 启动 / 停止

- (BOOL)startWithHost:(NSString *)host
                 port:(int)port
                voice:(NSString *)voice
                 mode:(NSString *)mode
                error:(NSString **_Nullable)errMsg {
  [self stop];
  if (host.length == 0 || port <= 0 || port > 65535) {
    if (errMsg) *errMsg = @"服务器地址或端口无效";
    return NO;
  }

  // 1) UDP：connect 后只跟这台服务器收发
  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_DGRAM;
  char portStr[16];
  snprintf(portStr, sizeof(portStr), "%d", port);
  struct addrinfo *res = NULL;
  int ge = getaddrinfo(host.UTF8String, portStr, &hints, &res);
  if (ge != 0 || !res) {
    if (errMsg) *errMsg = [NSString stringWithFormat:@"服务器地址解析失败：%@", host];
    return NO;
  }
  int fd = socket(res->ai_family, res->ai_socktype, 0);
  if (fd < 0) {
    freeaddrinfo(res);
    if (errMsg) *errMsg = @"创建 UDP socket 失败";
    return NO;
  }
  int bufSz = 1 << 20;
  setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bufSz, sizeof(bufSz));
  setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &bufSz, sizeof(bufSz));
  if (connect(fd, res->ai_addr, res->ai_addrlen) != 0) {
    freeaddrinfo(res);
    close(fd);
    if (errMsg) *errMsg = [NSString stringWithFormat:@"连接 %@:%d 失败", host, port];
    return NO;
  }
  freeaddrinfo(res);
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
  _fd = fd;

  _voice = voice.length ? voice : @"mv_yuqian";
  _mode = [mode isEqualToString:@"bypass"] ? @"bypass" : @"meanvc2";
  _txPkts = 0; _rxPkts = 0; _lostPkts = 0; _underruns = 0; _rxDropped = 0;
  _lastSeq = -1; _rttMs = 0; _srvRtf = 0; _tickCount = 0; _txSeq = 0;
  _txR = _txW = 0; _rxR = _rxW = 0; _playing = 0; _talking = 0;
  _dsPos = 0; _dsPhase = 0;
  memset(_dsHist, 0, sizeof(_dsHist));

  _txQueue = dispatch_queue_create("rb_lan.tx", DISPATCH_QUEUE_SERIAL);
  _rxQueue = dispatch_queue_create("rb_lan.rx", DISPATCH_QUEUE_SERIAL);
  _ctlQueue = dispatch_queue_create("rb_lan.ctl", DISPATCH_QUEUE_SERIAL);

  __weak RbLanClient *ws = self;

  // 2) 接收事件源
  _rxSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)_fd, 0, _rxQueue);
  dispatch_source_set_event_handler(_rxSrc, ^{ [ws rxDrain]; });
  dispatch_resume(_rxSrc);

  // 3) VPIO 全双工引擎
  RbVpioEngine *eng = [[RbVpioEngine alloc] init];
  eng.ioBufferSeconds = 0.01;
  eng.captureBlock = ^(const float *pcm, UInt32 frames) { [ws onCapture:pcm frames:frames]; };
  eng.renderBlock = ^(float *pcm, UInt32 frames) { [ws onRender:pcm frames:frames]; };
  NSError *se = nil;
  if (![eng start:&se]) {
    [self teardown];
    if (errMsg) *errMsg = se.localizedDescription.length ? se.localizedDescription : @"音频引擎启动失败（检查麦克风权限）";
    return NO;
  }
  _engine = eng;
  _sampleRate = eng.sampleRate;
  [eng setSpeaker:_speakerWanted];
  if (fabs(_sampleRate - 48000.0) > 1.0) {
    [self emit:@"log" payload:@{@"msg": [NSString stringWithFormat:@"注意：VPIO 实际采样率 %.0f Hz（不是 48000），声音会变调", _sampleRate]}];
  }

  // 4) 20ms 上行定时器
  _txTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _txQueue);
  dispatch_source_set_timer(_txTimer,
                            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(20 * NSEC_PER_MSEC)),
                            (uint64_t)(20 * NSEC_PER_MSEC), (uint64_t)(2 * NSEC_PER_MSEC));
  dispatch_source_set_event_handler(_txTimer, ^{ [ws onTxTick]; });
  dispatch_resume(_txTimer);

  _running = YES;

  // 5) hello
  NSMutableDictionary *hello = [NSMutableDictionary dictionary];
  hello[@"cmd"] = @"hello";
  hello[@"voice"] = _voice;
  hello[@"mode"] = _mode;
  [self sendCtrl:hello];
  [self emit:@"log" payload:@{@"msg": [NSString stringWithFormat:@"已连接 %@:%d（语音引擎 sr=%.0f）", host, port, _sampleRate]}];
  [self emit:@"state" payload:@{@"state": @"connected"}];
  return YES;
}

- (void)teardown {
  if (_txTimer) { dispatch_source_cancel(_txTimer); _txTimer = nil; }
  if (_rxSrc) { dispatch_source_cancel(_rxSrc); _rxSrc = nil; }
  if (_engine) { [_engine stop]; _engine = nil; }
  if (_fd >= 0) { close(_fd); _fd = -1; }
  _running = NO;
  _talking = 0;
  _playing = 0;
  _txR = _txW = 0;
  _rxR = _rxW = 0;
}

- (void)stop {
  if (!_running && !_engine && _fd < 0) return;
  BOOL wasRunning = _running;
  [self teardown];
  if (wasRunning) [self emit:@"state" payload:@{@"state": @"disconnected"}];
}

- (NSDictionary *)debugInfo {
  int32_t avail = _rxW - _rxR;
  return @{
    @"running": @(_running),
    @"sr": @(_sampleRate),
    @"mode": _mode ?: @"",
    @"voice": _voice ?: @"",
    @"talking": @(_talking != 0),
    @"bufMs": @(avail / 48.0),
    @"prefillMs": @(_prefill / 48.0),
    @"rttMs": @(_rttMs),
    @"txPkts": @(_txPkts),
    @"rxPkts": @(_rxPkts),
    @"lostPkts": @(_lostPkts),
    @"underruns": @(_underruns),
  };
}

#pragma mark - 控制包

- (void)sendPacket:(NSData *)pkt {
  int fd = _fd;
  if (fd < 0) return;
  ssize_t n = send(fd, pkt.bytes, pkt.length, 0);
  (void)n;
}

- (void)sendCtrl:(NSDictionary *)obj {
  if (_fd < 0) return;
  NSData *body = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
  if (!body) return;
  NSMutableData *pkt = [NSMutableData dataWithCapacity:8 + body.length];
  uint8_t hdr[8] = {kMagic[0], kMagic[1], kMagic[2], kMagic[3], kTypeCtrl, 0, 0, 0};
  [pkt appendBytes:hdr length:8];
  [pkt appendData:body];
  int fd = _fd;
  dispatch_queue_t q = _ctlQueue;
  if (!q) return;
  dispatch_async(q, ^{
    if (self->_fd == fd && fd >= 0) send(fd, pkt.bytes, pkt.length, 0);
  });
}

- (void)setVoice:(NSString *)voiceId {
  if (voiceId.length == 0) return;
  _voice = voiceId;
  [self sendCtrl:@{@"cmd": @"voice", @"id": voiceId}];
}

- (void)setMode:(NSString *)mode {
  _mode = [mode isEqualToString:@"bypass"] ? @"bypass" : @"meanvc2";
  [self sendCtrl:@{@"cmd": @"mode", @"mode": _mode}];
  // 切模式后旧音频不要了
  _rxR = 0; _rxW = 0; _playing = 0; _lastSeq = -1;
}

- (void)setMonitorGain:(double)gain {
  if (gain < 0) gain = 0;
  if (gain > 2.0) gain = 2.0;
  _gain = (float)gain;
}

- (void)setSpeaker:(BOOL)on {
  _speakerWanted = on;
  [_engine setSpeaker:on];
}

- (void)setTalking:(BOOL)on {
  if (!_running) return;
  if (on) {
    if (_talking) return;
    // 清空收发缓冲，丢掉上一段残留
    _txR = 0; _txW = 0;
    _rxR = 0; _rxW = 0; _playing = 0; _lastSeq = -1;
    _dsPos = 0; _dsPhase = 0; memset(_dsHist, 0, sizeof(_dsHist));
    // 先通知服务器重置流状态（清掉上一句的 DiT/vocoder 尾巴），再放开上行
    NSData *body = [NSJSONSerialization dataWithJSONObject:@{@"cmd": @"reset"} options:0 error:nil];
    int fd = _fd;
    dispatch_async(_ctlQueue, ^{
      if (fd < 0) return;
      uint8_t buf[64];
      uint8_t hdr[8] = {kMagic[0], kMagic[1], kMagic[2], kMagic[3], kTypeCtrl, 0, 0, 0};
      memcpy(buf, hdr, 8);
      NSUInteger n = body.length > sizeof(buf) - 8 ? sizeof(buf) - 8 : body.length;
      memcpy(buf + 8, body.bytes, n);
      send(fd, buf, 8 + n, 0);
      dispatch_queue_t tq = self->_txQueue;
      if (!tq) return;
      __weak RbLanClient *ws = self;
      dispatch_async(tq, ^{
        RbLanClient *ss = ws;
        if (ss && ss->_running) ss->_talking = 1;
      });
    });
  } else {
    _talking = 0;
  }
}

#pragma mark - 上行：采集（VPIO 实时线程）

- (void)onCapture:(const float *)pcm frames:(UInt32)frames {
  if (!_talking) return;
  const float *lp = _lp;
  for (UInt32 i = 0; i < frames; i++) {
    _dsHist[_dsPos] = pcm[i];
    if (_dsPhase == 0) {
      float acc = 0.0f;
      int idx = _dsPos;
      for (int k = 0; k < kResTaps; k++) {
        acc += lp[k] * _dsHist[idx];
        idx--;
        if (idx < 0) idx += kResTaps;
      }
      int32_t w = __atomic_load_n(&_txW, __ATOMIC_RELAXED);
      int32_t r = __atomic_load_n(&_txR, __ATOMIC_ACQUIRE);
      if (w - r < kTxCap) {
        float v = acc * 32767.0f;
        if (v > 32767.0f) v = 32767.0f;
        else if (v < -32768.0f) v = -32768.0f;
        _txRing[w % kTxCap] = (int16_t)lrintf(v);
        __atomic_store_n(&_txW, w + 1, __ATOMIC_RELEASE);
      }
    }
    _dsPos++;
    if (_dsPos >= kResTaps) _dsPos = 0;
    _dsPhase++;
    if (_dsPhase >= 3) _dsPhase = 0;
  }
}

#pragma mark - 上行：20ms 定时器

- (void)onTxTick {
  if (!_running) return;
  _tickCount++;

  if (_talking) {
    for (int guard = 0; guard < 8; guard++) {
      int32_t r = __atomic_load_n(&_txR, __ATOMIC_RELAXED);
      int32_t w = __atomic_load_n(&_txW, __ATOMIC_ACQUIRE);
      if (w - r < kFrame16) break;
      uint8_t pkt[8 + kFrame16 * 2];
      memcpy(pkt, kMagic, 4);
      pkt[4] = kTypeAudio;
      pkt[5] = 0;
      int32_t seq = (int32_t)(_txSeq & 0xffff);
      _txSeq++;
      pkt[6] = (uint8_t)(seq & 0xff);
      pkt[7] = (uint8_t)((seq >> 8) & 0xff);
      int16_t *out = (int16_t *)(pkt + 8);
      for (int i = 0; i < kFrame16; i++) out[i] = _txRing[(r + i) % kTxCap];
      __atomic_store_n(&_txR, r + kFrame16, __ATOMIC_RELEASE);
      int fd = _fd;
      if (fd >= 0) send(fd, pkt, sizeof(pkt), 0);
      _txPkts++;
    }
  } else {
    // 没按说话：不留旧数据
    _txR = 0;
    _txW = 0;
  }

  if (_tickCount % 50 == 0) {
    // 每秒：ping + 上抛统计
    NSDictionary *ping = @{@"cmd": @"ping", @"t": @(rb_now_ms())};
    NSData *body = [NSJSONSerialization dataWithJSONObject:ping options:0 error:nil];
    int fd = _fd;
    if (fd >= 0 && body) {
      uint8_t pkt[8 + 64];
      memcpy(pkt, kMagic, 4);
      pkt[4] = kTypeCtrl; pkt[5] = 0; pkt[6] = 0; pkt[7] = 0;
      NSUInteger n = body.length > 56 ? 56 : body.length;
      memcpy(pkt + 8, body.bytes, n);
      send(fd, pkt, 8 + n, 0);
    }
    int32_t avail = _rxW - _rxR;
    NSDictionary *st = @{
      @"rttMs": @(_rttMs),
      @"txPkts": @(_txPkts),
      @"rxPkts": @(_rxPkts),
      @"lostPkts": @(_lostPkts),
      @"underruns": @(_underruns),
      @"bufMs": @(avail / 48.0),
      @"prefillMs": @(_prefill / 48.0),
      @"srvRtf": @(_srvRtf),
      @"voice": _voice ?: @"",
      @"mode": _mode ?: @"",
      @"talking": @(_talking != 0),
      @"sr": @(_sampleRate),
    };
    [self emit:@"stats" payload:st];
  }
}

#pragma mark - 下行：socket 收包

- (void)rxDrain {
  if (_fd < 0) return;
  uint8_t buf[4096];
  for (;;) {
    ssize_t n = recv(_fd, buf, sizeof(buf), 0);
    if (n <= 0) break;
    if (n < 8 || memcmp(buf, kMagic, 4) != 0) continue;
    uint8_t type = buf[4];
    if (type == kTypeAudio) {
      int ns = (int)((n - 8) / 2);
      if (ns <= 0) continue;
      int32_t seq = (int32_t)(buf[6] | (buf[7] << 8));
      int32_t last = __atomic_load_n(&_lastSeq, __ATOMIC_RELAXED);
      if (last >= 0) {
        int32_t d = (seq - last) & 0xffff;
        if (d > 1 && d < 1000) _lostPkts += d - 1;
      }
      __atomic_store_n(&_lastSeq, seq, __ATOMIC_RELAXED);
      _rxPkts++;
      const int16_t *pcm = (const int16_t *)(buf + 8);
      int32_t w = __atomic_load_n(&_rxW, __ATOMIC_RELAXED);
      int32_t r = __atomic_load_n(&_rxR, __ATOMIC_ACQUIRE);
      int32_t room = kRxCap - (w - r);
      if (room < ns) { _rxDropped += ns - (room > 0 ? room : 0); if (room <= 0) continue; }
      int cnt = ns < room ? ns : room;
      for (int i = 0; i < cnt; i++) {
        _rxRing[(w + i) % kRxCap] = (float)pcm[i] / 32768.0f;
      }
      __atomic_store_n(&_rxW, w + cnt, __ATOMIC_RELEASE);
    } else if (type == kTypeCtrl) {
      NSData *d = [NSData dataWithBytes:buf + 8 length:(NSUInteger)(n - 8)];
      id obj = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
      if ([obj isKindOfClass:[NSDictionary class]]) [self handleCtrl:(NSDictionary *)obj];
    }
  }
}

- (void)handleCtrl:(NSDictionary *)j {
  NSString *type = [j[@"type"] isKindOfClass:[NSString class]] ? j[@"type"] : @"";
  if ([type isEqualToString:@"pong"]) {
    double t = [j[@"t"] isKindOfClass:[NSNumber class]] ? [j[@"t"] doubleValue] : 0;
    double now = rb_now_ms();
    if (t > 0 && now >= t && now - t < 10000) _rttMs = now - t;
    return;
  }
  if ([type isEqualToString:@"stats"]) {
    double rtf = [j[@"rtf"] isKindOfClass:[NSNumber class]] ? [j[@"rtf"] doubleValue] : 0;
    _srvRtf = rtf;
    return;
  }
  if ([type isEqualToString:@"hello"]) {
    if ([j[@"mode"] isKindOfClass:[NSString class]]) _mode = j[@"mode"];
    if ([j[@"voice"] isKindOfClass:[NSString class]]) _voice = j[@"voice"];
    [self emit:@"hello" payload:j];
    return;
  }
  if ([type isEqualToString:@"error"]) {
    [self emit:@"error" payload:@{@"msg": j[@"msg"] ?: @"服务器错误"}];
    return;
  }
  if ([type isEqualToString:@"reset"]) {
    // 服务器已 flush 完旧流并回 ack：此时把下行缓冲再清一次，丢掉上一句的尾音
    if ([j[@"ok"] boolValue]) {
      _rxR = 0;
      _rxW = 0;
      _playing = 0;
      _lastSeq = -1;
    }
    [self emit:type payload:j];
    return;
  }
  if ([type isEqualToString:@"voice"] || [type isEqualToString:@"mode"] || [type isEqualToString:@"status"]) {
    [self emit:type payload:j];
  }
}

#pragma mark - 下行：播放（VPIO 实时线程）

- (void)onRender:(float *)pcm frames:(UInt32)frames {
  if (!_playing) {
    int32_t avail = __atomic_load_n(&_rxW, __ATOMIC_RELAXED) - __atomic_load_n(&_rxR, __ATOMIC_RELAXED);
    if (avail >= _prefill) {
      _playing = 1;
    } else {
      memset(pcm, 0, (size_t)frames * sizeof(float));
      return;
    }
  }
  float g = _gain;
  int32_t r = __atomic_load_n(&_rxR, __ATOMIC_RELAXED);
  int32_t w = __atomic_load_n(&_rxW, __ATOMIC_ACQUIRE);
  UInt32 i = 0;
  for (; i < frames; i++) {
    if (r >= w) {
      _underruns++;
      _playing = 0;
      break;
    }
    float v = _rxRing[r % kRxCap] * g;
    if (v > 1.0f) v = 1.0f;
    else if (v < -1.0f) v = -1.0f;
    pcm[i] = v;
    r++;
  }
  __atomic_store_n(&_rxR, r, __ATOMIC_RELEASE);
  if (i < frames) memset(pcm + i, 0, (size_t)(frames - i) * sizeof(float));
}

@end