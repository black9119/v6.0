//
//  RbLanClient.h
//  rb_lan (v6.0 本地服务器)
//
//  手机 ↔ PC 本地变声服务器的原生客户端：
//    - 采集：RbVpioEngine（VoiceProcessingIO，全双工 + 系统 AEC/NS/AGC）→ 48k float
//            → 3:1 低通抽取成 16k int16 → UDP 20ms 一包发给 PC
//    - 播放：UDP 收到服务器回传的 48k int16 PCM → float 写入环形抖动缓冲
//            → VPIO render 回调按需取走（预缓冲 prefillMs 起播，欠载计数）
//    - 控制：JSON 文本包（hello / voice / mode / reset / ping），与 pc-server/PROTOCOL.md 一致
//
//  线程模型：
//    captureBlock / renderBlock  跑在 VPIO 实时线程，只碰环形缓冲（单读单写，无锁）
//    _txQueue   20ms 定时器：从 txRing 取 320 样本发 UDP；每秒发 ping
//    _rxQueue   socket 可读事件：解包 → 音频写 rxRing / JSON 交回主线程上抛事件
//    _ctlQueue  发送 JSON 控制包（不阻塞主线程 / 实时线程）
//

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface RbLanClient : NSObject

/// 运行态变化 / 服务器回包 / 统计，全部回调到主线程。
/// type: @"stats" / @"hello" / @"voice" / @"mode" / @"reset" / @"error" / @"log" / @"state"
@property (nonatomic, copy, nullable) void (^onEvent)(NSString *type, NSDictionary *payload);

@property (nonatomic, readonly) BOOL running;

+ (instancetype)shared;

/// 建立 UDP 连接并启动 VPIO。失败返回 NO 并给出中文原因。
- (BOOL)startWithHost:(NSString *)host
                 port:(int)port
                voice:(NSString *)voice
                 mode:(NSString *)mode
                error:(NSString *_Nullable *_Nullable)errMsg;

- (void)stop;

- (void)setVoice:(NSString *)voiceId;
- (void)setMode:(NSString *)mode;       // meanvc2 / bypass
- (void)setMonitorGain:(double)gain;    // 0 ~ 2.0
- (void)setSpeaker:(BOOL)on;
/// 按住说话：YES 清空收发缓冲 + 通知服务器 reset 后开始上行；NO 停上行（已收到的尾音继续播完）
- (void)setTalking:(BOOL)on;

/// 调试信息：采样率 / 预缓冲 / 收发计数等
- (NSDictionary *)debugInfo;

@end

NS_ASSUME_NONNULL_END