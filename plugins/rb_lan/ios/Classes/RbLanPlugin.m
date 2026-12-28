//
//  RbLanPlugin.m
//  rb_lan (v6.0 本地服务器)
//
//  Flutter MethodChannel "rb_lan"：
//    start {host, port, voice, mode, gain, speaker} -> {ok, error}
//    stop / setVoice{id} / setMode{mode} / setGain{gain} / setSpeaker{on} / setTalking{on} / info
//  事件（原生 → Dart）：channel.invokeMethod("event", {type, data})
//    type: stats / hello / voice / mode / reset / status / error / log / state
//

#import "RbLanPlugin.h"
#import "RbLanClient.h"

@implementation RbLanPlugin {
  FlutterMethodChannel *_channel;
  RbLanClient *_client;
}

+ (void)registerWithRegistrar:(NSObject<FlutterPluginRegistrar> *)registrar {
  FlutterMethodChannel *channel =
      [FlutterMethodChannel methodChannelWithName:@"rb_lan"
                                  binaryMessenger:[registrar messenger]];
  RbLanPlugin *instance = [[RbLanPlugin alloc] init];
  instance->_channel = channel;
  [registrar addMethodCallDelegate:instance channel:channel];
}

- (instancetype)init {
  self = [super init];
  if (self) {
    _client = [RbLanClient shared];
    __weak RbLanPlugin *wp = self;
    _client.onEvent = ^(NSString *type, NSDictionary *payload) {
      RbLanPlugin *sp = wp;
      if (!sp || !sp->_channel) return;
      void (^send)(void) = ^{
        [sp->_channel invokeMethod:@"event" arguments:@{@"type": type ?: @"", @"data": payload ?: @{}}];
      };
      if ([NSThread isMainThread]) send(); else dispatch_async(dispatch_get_main_queue(), send);
    };
  }
  return self;
}

- (void)handleMethodCall:(FlutterMethodCall *)call result:(FlutterResult)result {
  NSDictionary *args = [call.arguments isKindOfClass:[NSDictionary class]] ? call.arguments : @{};
  NSString *m = call.method;
  if ([m isEqualToString:@"start"]) {
    NSString *host = [args[@"host"] isKindOfClass:[NSString class]] ? args[@"host"] : @"";
    int port = [args[@"port"] isKindOfClass:[NSNumber class]] ? [args[@"port"] intValue] : 9500;
    NSString *voice = [args[@"voice"] isKindOfClass:[NSString class]] ? args[@"voice"] : @"mv_yuqian";
    NSString *mode = [args[@"mode"] isKindOfClass:[NSString class]] ? args[@"mode"] : @"meanvc2";
    double gain = [args[@"gain"] isKindOfClass:[NSNumber class]] ? [args[@"gain"] doubleValue] : 1.0;
    BOOL speaker = [args[@"speaker"] isKindOfClass:[NSNumber class]] ? [args[@"speaker"] boolValue] : NO;
    [_client setMonitorGain:gain];
    [_client setSpeaker:speaker];
    NSString *err = nil;
    BOOL ok = [_client startWithHost:host port:port voice:voice mode:mode error:&err];
    result(@{@"ok": @(ok), @"error": err ?: @""});
  } else if ([m isEqualToString:@"stop"]) {
    [_client stop];
    result(@{@"ok": @YES});
  } else if ([m isEqualToString:@"setVoice"]) {
    NSString *vid = [args[@"id"] isKindOfClass:[NSString class]] ? args[@"id"] : @"";
    [_client setVoice:vid];
    result(@{@"ok": @YES});
  } else if ([m isEqualToString:@"setMode"]) {
    NSString *mode = [args[@"mode"] isKindOfClass:[NSString class]] ? args[@"mode"] : @"meanvc2";
    [_client setMode:mode];
    result(@{@"ok": @YES});
  } else if ([m isEqualToString:@"setGain"]) {
    double gain = [args[@"gain"] isKindOfClass:[NSNumber class]] ? [args[@"gain"] doubleValue] : 1.0;
    [_client setMonitorGain:gain];
    result(@{@"ok": @YES});
  } else if ([m isEqualToString:@"setSpeaker"]) {
    BOOL on = [args[@"on"] isKindOfClass:[NSNumber class]] ? [args[@"on"] boolValue] : NO;
    [_client setSpeaker:on];
    result(@{@"ok": @YES});
  } else if ([m isEqualToString:@"setTalking"]) {
    BOOL on = [args[@"on"] isKindOfClass:[NSNumber class]] ? [args[@"on"] boolValue] : NO;
    [_client setTalking:on];
    result(@{@"ok": @YES});
  } else if ([m isEqualToString:@"info"]) {
    result([_client debugInfo]);
  } else {
    result(FlutterMethodNotImplemented);
  }
}

@end
