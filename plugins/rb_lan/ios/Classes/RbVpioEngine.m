//
//  RbVpioEngine.m
//  ios_voice_controller v5.0
//
//  自建 VPIO（VoiceProcessingIO）音频引擎实现。
//  直接使用 AudioUnit API（kAudioUnitSubType_VoiceProcessingIO，iOS 7+，iOS 12 可用），
//  不走 AVAudioEngine.setVoiceProcessingEnabled（那个 API 是 iOS 13+ 才开放的，iOS 12 调不到）。
//
//  一条 IO、全双工：
//    - output bus(0) 的 render callback：由外部填入「本机要播放的远端语音」，
//      这份 PCM 同时就是 VPIO 内部 AEC 的参考信号；
//    - input bus(1) 的 input callback：AudioUnitRender 取回已过 AEC/NS/AGC 的麦克风 PCM，
//      交给外部（送 ZEGO 自定义采集上行）。
//

#import "RbVpioEngine.h"

#import <AVFoundation/AVFoundation.h>
#import <os/log.h>

static const UInt32 kRbVpioMaxFrames = 4096; // 96kHz 下单缓冲 42ms，足够

@interface RbVpioEngine () {
@public
  AudioUnit _au;
  BOOL _running;
  double _sampleRate;
  BOOL _speakerOn;
  BOOL _agcEnabled;
  AudioBufferList *_capList;
  float *_capBuf;
}
@end

static OSStatus rb_vpio_render_cb(void *inRefCon,
                                  AudioUnitRenderActionFlags *ioActionFlags,
                                  const AudioTimeStamp *inTimeStamp,
                                  UInt32 inBusNumber,
                                  UInt32 inNumberFrames,
                                  AudioBufferList *ioData) {
  RbVpioEngine *self = (__bridge RbVpioEngine *)inRefCon;
  if (!ioData || ioData->mNumberBuffers < 1) return noErr;
  AudioBuffer *ab = &ioData->mBuffers[0];
  float *out = (float *)ab->mData;
  if (!out) return noErr;
  UInt32 n = inNumberFrames;
  if (n * sizeof(float) > ab->mDataByteSize) {
    n = ab->mDataByteSize / (UInt32)sizeof(float);
  }
  memset(out, 0, n * sizeof(float));
  RbVpioRenderBlock rb = self.renderBlock;
  if (rb) rb(out, n);
  return noErr;
}

static OSStatus rb_vpio_input_cb(void *inRefCon,
                                 AudioUnitRenderActionFlags *ioActionFlags,
                                 const AudioTimeStamp *inTimeStamp,
                                 UInt32 inBusNumber,
                                 UInt32 inNumberFrames,
                                 AudioBufferList *ioData) {
  RbVpioEngine *self = (__bridge RbVpioEngine *)inRefCon;
  if (!self->_capList || !self->_capBuf) return noErr;
  UInt32 n = inNumberFrames;
  if (n > kRbVpioMaxFrames) n = kRbVpioMaxFrames; // 理论上不会发生（已设 MaxFramesPerSlice）

  // 输入总线（bus 1）的格式是 48k 单声道 float32，一次只一个 buffer
  self->_capList->mBuffers[0].mDataByteSize = n * (UInt32)sizeof(float);
  self->_capList->mBuffers[0].mData = self->_capBuf;
  OSStatus st = AudioUnitRender(self->_au, ioActionFlags, inTimeStamp, 1, n, self->_capList);
  if (st != noErr) return st;
  RbVpioCaptureBlock cb = self.captureBlock;
  if (cb) cb(self->_capBuf, n);
  return noErr;
}

@implementation RbVpioEngine

- (instancetype)init {
  self = [super init];
  if (self) {
    _sampleRate = 48000.0;
    _agcEnabled = YES;
    _ioBufferSeconds = 0.01;        // 与 v5.0.14 一致
    _bypassVoiceProcessing = NO;    // 与 v5.0.14 一致
    _capBuf = (float *)calloc(kRbVpioMaxFrames, sizeof(float));
    _capList = (AudioBufferList *)calloc(1, sizeof(AudioBufferList) + sizeof(AudioBuffer));
    if (_capList) {
      _capList->mNumberBuffers = 1;
      _capList->mBuffers[0].mNumberChannels = 1;
      _capList->mBuffers[0].mDataByteSize = kRbVpioMaxFrames * (UInt32)sizeof(float);
      _capList->mBuffers[0].mData = _capBuf;
    }
  }
  return self;
}

- (void)dealloc {
  [self stop];
  if (_capList) {
    free(_capList);
    _capList = NULL;
  }
  if (_capBuf) {
    free(_capBuf);
    _capBuf = NULL;
  }
}

- (BOOL)running {
  return _running;
}

- (double)sampleRate {
  return _sampleRate;
}

- (BOOL)start:(NSError **)error {
  if (_running) return YES;
  if (!_capList || !_capBuf) {
    if (error) {
      *error = [NSError errorWithDomain:@"rb_vpio" code:-1
                               userInfo:@{NSLocalizedDescriptionKey: @"缓冲分配失败"}];
    }
    return NO;
  }

  // 1) 音频会话：通话形态（PlayAndRecord + VoiceChat），VPIO 需要它
  AVAudioSession *session = [AVAudioSession sharedInstance];
  NSError *se = nil;
  [session setCategory:AVAudioSessionCategoryPlayAndRecord
                  mode:AVAudioSessionModeVoiceChat
               options:AVAudioSessionCategoryOptionAllowBluetooth
                 error:&se];
  if (se) NSLog(@"[RbVpio] setCategory 失败: %@", se.localizedDescription);
  [session setPreferredSampleRate:48000.0 error:nil];
  // v5.0.15 诊断：IO 缓冲时长可配（默认 0.01=10ms）。20ms 用来验证欠载类咔咔。
  double ioDur = _ioBufferSeconds > 0.0 ? _ioBufferSeconds : 0.01;
  if (ioDur < 0.005) ioDur = 0.005;
  if (ioDur > 0.04) ioDur = 0.04;
  [session setPreferredIOBufferDuration:ioDur error:nil];
  [session setActive:YES error:&se];
  if (se) {
    NSLog(@"[RbVpio] setActive 失败: %@", se.localizedDescription);
  }
  // v5.0.1：客户侧格式必须跟会话实际采样率一致，否则 AudioUnitInitialize 失败
  // 或变调（iPhone 7 多数情况 48k，但不能假设）。
  double actualSr = session.sampleRate;
  if (actualSr >= 8000.0 && actualSr <= 96000.0) {
    _sampleRate = actualSr;
  }
  if (_speakerOn) {
    [session overrideOutputAudioPort:AVAudioSessionPortOverrideSpeaker error:nil];
  }

  // 2) 创建 VoiceProcessingIO 单元
  AudioComponentDescription desc;
  memset(&desc, 0, sizeof(desc));
  desc.componentType = kAudioUnitType_Output;
  desc.componentSubType = kAudioUnitSubType_VoiceProcessingIO;
  desc.componentManufacturer = kAudioUnitManufacturer_Apple;
  AudioComponent comp = AudioComponentFindNext(NULL, &desc);
  if (!comp) {
    if (error) {
      *error = [NSError errorWithDomain:@"rb_vpio" code:-2
                               userInfo:@{NSLocalizedDescriptionKey: @"找不到 VoiceProcessingIO 单元"}];
    }
    return NO;
  }
  OSStatus st = AudioComponentInstanceNew(comp, &_au);
  if (st != noErr || !_au) {
    if (error) {
      *error = [NSError errorWithDomain:@"rb_vpio" code:(NSInteger)st
                               userInfo:@{NSLocalizedDescriptionKey:
                                              [NSString stringWithFormat:@"AudioComponentInstanceNew=%d", (int)st]}];
    }
    return NO;
  }

  // 3) 打开输入（bus 1）与输出（bus 0）
  UInt32 one = 1;
  AudioUnitSetProperty(_au, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1,
                       &one, sizeof(one));
  AudioUnitSetProperty(_au, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0,
                       &one, sizeof(one));

  // 4) 客户侧格式：48kHz 单声道 float32（VPIO 内部自动和硬件协商）
  AudioStreamBasicDescription fmt;
  memset(&fmt, 0, sizeof(fmt));
  fmt.mSampleRate = _sampleRate;
  fmt.mFormatID = kAudioFormatLinearPCM;
  fmt.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  fmt.mBitsPerChannel = 32;
  fmt.mChannelsPerFrame = 1;
  fmt.mFramesPerPacket = 1;
  fmt.mBytesPerFrame = 4;
  fmt.mBytesPerPacket = 4;
  st = AudioUnitSetProperty(_au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0,
                            &fmt, sizeof(fmt));
  if (st != noErr) {
    NSLog(@"[RbVpio] 设播放格式失败=%d", (int)st);
  }
  st = AudioUnitSetProperty(_au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1,
                            &fmt, sizeof(fmt));
  if (st != noErr) {
    NSLog(@"[RbVpio] 设采集格式失败=%d", (int)st);
  }

  // 单次回调帧数上限，避免 >4096 帧越界
  UInt32 maxFrames = kRbVpioMaxFrames;
  AudioUnitSetProperty(_au, kAudioUnitProperty_MaximumFramesPerSlice,
                       kAudioUnitScope_Global, 0, &maxFrames, sizeof(maxFrames));

  // 5) 参数：AEC/NS 由 VPIO 默认开启，AGC 按调用方要求（初始化前设定最稳，
  // 运行中改这个属性在旧系统上可能返回错误）。
  UInt32 enable = _agcEnabled ? 1 : 0;
  AudioUnitSetProperty(_au, kAUVoiceIOProperty_VoiceProcessingEnableAGC,
                       kAudioUnitScope_Global, 0, &enable, sizeof(enable));

  // 5.1) v5.0.15 诊断：可选旁路系统语音处理（AEC/NS/NLP）。
  // kAUVoiceIOProperty_BypassVoiceProcessing = 2100（iOS 13+）。这里故意用数字，
  // 避免旧 SDK 没有该枚举导致编译失败；设置失败只记日志，不影响通话。
  if (_bypassVoiceProcessing) {
    UInt32 bypass = 1;
    OSStatus bst = AudioUnitSetProperty(_au, (AudioUnitPropertyID)2100,
                                        kAudioUnitScope_Global, 0, &bypass, sizeof(bypass));
    NSLog(@"[RbVpio] 旁路语音处理 设置结果=%d（0 表示成功；非 0 表示本机不支持）", (int)bst);
    // 旁路后 AGC 无意义，除非调用方显式要
    if (!_agcEnabled) {
      UInt32 zero = 0;
      AudioUnitSetProperty(_au, kAUVoiceIOProperty_VoiceProcessingEnableAGC,
                           kAudioUnitScope_Global, 0, &zero, sizeof(zero));
    }
  }

  // 6) 回调
  AURenderCallbackStruct renderCb;
  renderCb.inputProc = rb_vpio_render_cb;
  renderCb.inputProcRefCon = (__bridge void *)self;
  AudioUnitSetProperty(_au, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0,
                       &renderCb, sizeof(renderCb));

  AURenderCallbackStruct inputCb;
  inputCb.inputProc = rb_vpio_input_cb;
  inputCb.inputProcRefCon = (__bridge void *)self;
  AudioUnitSetProperty(_au, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1,
                       &inputCb, sizeof(inputCb));

  // 7) 初始化 + 启动
  st = AudioUnitInitialize(_au);
  if (st != noErr) {
    if (error) {
      *error = [NSError errorWithDomain:@"rb_vpio" code:(NSInteger)st
                               userInfo:@{NSLocalizedDescriptionKey:
                                              [NSString stringWithFormat:@"AudioUnitInitialize=%d", (int)st]}];
    }
    AudioComponentInstanceDispose(_au);
    _au = NULL;
    return NO;
  }
  st = AudioOutputUnitStart(_au);
  if (st != noErr) {
    if (error) {
      *error = [NSError errorWithDomain:@"rb_vpio" code:(NSInteger)st
                               userInfo:@{NSLocalizedDescriptionKey:
                                              [NSString stringWithFormat:@"AudioOutputUnitStart=%d", (int)st]}];
    }
    AudioUnitUninitialize(_au);
    AudioComponentInstanceDispose(_au);
    _au = NULL;
    return NO;
  }
  _running = YES;
  NSLog(@"[RbVpio] VPIO 已启动 sr=%.0f sessionSR=%.0f", _sampleRate, session.sampleRate);
  return YES;
}

- (void)stop {
  if (!_au) {
    _running = NO;
    return;
  }
  AudioOutputUnitStop(_au);
  AudioUnitUninitialize(_au);
  AudioComponentInstanceDispose(_au);
  _au = NULL;
  _running = NO;
  // 挂断后交还音频会话，避免通话结束仍占着麦克风（状态栏红灯不灭）
  NSError *se = nil;
  [[AVAudioSession sharedInstance] setActive:NO
                                 withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                                       error:&se];
  NSLog(@"[RbVpio] VPIO 已停止 %@", se ? se.localizedDescription : @"");
}

- (void)setSpeaker:(BOOL)on {
  _speakerOn = on;
  AVAudioSession *session = [AVAudioSession sharedInstance];
  NSError *err = nil;
  [session overrideOutputAudioPort:(on ? AVAudioSessionPortOverrideSpeaker
                                       : AVAudioSessionPortOverrideNone)
                             error:&err];
  if (err) NSLog(@"[RbVpio] overrideOutputAudioPort(%d) 失败: %@", on, err.localizedDescription);
}

- (void)setAGCEnabled:(BOOL)enabled {
  _agcEnabled = enabled;
  if (!_au) return;
  UInt32 v = enabled ? 1 : 0;
  OSStatus st = AudioUnitSetProperty(_au, kAUVoiceIOProperty_VoiceProcessingEnableAGC,
                                     kAudioUnitScope_Global, 0, &v, sizeof(v));
  if (st != noErr) NSLog(@"[RbVpio] 运行中设置 AGC=%d 返回 %d（下次启动生效）", enabled ? 1 : 0, (int)st);
}

@end