//
//  RbVpioEngine.h
//  ios_voice_controller v5.0
//
//  自建 VPIO（VoiceProcessingIO）音频引擎 —— A 端（iPhone 7 / iOS 12）全双工回声消除方案。
//
//  为什么自建 VPIO：
//    系统电话在免提大声播放时不会啸叫，是因为它走系统 VPIO（kAudioUnitSubType_VoiceProcessingIO），
//    回声消除由 A 系列芯片硬件/DSP 级 AEC 完成，参考信号是「本机即将播放的那一帧」，
//    与麦克风采集在同一个时间域，能精确对齐。而 4.0 的 A 端走 ZEGO 自带麦克风 + ZEGO 软件 AEC，
//    在 iOS 12 高音量（playVolume 200）下软件 AEC 消不净，AGC 再把残留回声当人声抬上去，
//    加上 B 端变声增益，环路增益 > 1 就免提啸叫。
//
//    本引擎用 AudioUnit API 直接创建 VPIO 单元（iOS 7 起就有，iOS 12 可用；
//    AVAudioEngine.setVoiceProcessingEnabled 只是 iOS 13 才开放的便捷开关），
//    让 A 端采集+播放走同一套 VPIO 单 IO，AEC/NS/AGC 全交给系统。
//
//  数据流：
//    采集：麦克风 → VPIO input(bus1，已过 AEC/NS/AGC) → captureBlock → ZEGO sendCustomAudioCapturePCMData
//    播放：ZEGO fetchCustomAudioRenderPCMData → renderBlock → VPIO output(bus0) → 扬声器
//    VPIO 的 AEC 参考信号 = renderBlock 提供给 output bus 的播放 PCM。
//
//  注意：本文件是 v5.0 第一版框架，编译通过为目标，尚未在 iOS 12 真机验证
//  （需验证：VPIO 格式协商、回调帧长、蓝牙路由、免提切换、与 ZEGO 自定义 IO 的衔接延迟）。
//

#import <Foundation/Foundation.h>
#import <AudioToolbox/AudioToolbox.h>

/// 采集回调：VPIO 已做完 AEC/NS/AGC 后的 PCM。
/// pcm 为 float32 单声道、48 kHz，frames 为帧数（非字节数）。
/// 回调跑在 VPIO 实时线程上，实现方只能拷贝数据，不能阻塞、不能 dispatch 同步等待。
typedef void (^RbVpioCaptureBlock)(const float *pcm, UInt32 frames);

/// 播放回调：请把「远端（B 端）语音」填入 pcm。
/// pcm 为 float32 单声道、48 kHz，frames 为要填充的帧数；填不满就补 0。
/// 回调同样跑在实时线程上。
typedef void (^RbVpioRenderBlock)(float *pcm, UInt32 frames);

@interface RbVpioEngine : NSObject

@property (nonatomic, copy) RbVpioCaptureBlock captureBlock; // 采集（已过 AEC）
@property (nonatomic, copy) RbVpioRenderBlock renderBlock;    // 播放（远端音频）

/// v5.0.15 诊断：IO 缓冲时长（秒）。启动时读取，默认 0.01（10ms）。
/// 5/10/20ms 三档用来验证"是不是欠载导致的咔咔"。
@property (nonatomic, assign) double ioBufferSeconds;
/// v5.0.15 诊断：旁路系统语音处理（AEC/NS/NLP）。启动时读取，默认 NO。
/// 旁路后 AEC 失效，只能在听筒（免提关）下测，否则必啸叫。
@property (nonatomic, assign) BOOL bypassVoiceProcessing;

/// 创建并启动 VPIO AudioUnit。返回 NO 表示失败（error 带原因）。
- (BOOL)start:(NSError **)error;

/// 停止并销毁 AudioUnit（幂等）。
- (void)stop;

/// 切换免提（扬声器）/ 听筒路由（操作共享 AVAudioSession 的 PortOverride）。
- (void)setSpeaker:(BOOL)on;

/// 系统 VoiceProcessing AGC 开关（kAUVoiceIOProperty_VoiceProcessingEnableAGC）。
- (void)setAGCEnabled:(BOOL)enabled;

@property (nonatomic, readonly) BOOL running;
@property (nonatomic, readonly) double sampleRate;

@end
