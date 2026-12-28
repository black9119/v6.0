library rb_lan;

import 'dart:async';

import 'package:flutter/services.dart';

/// 本地服务器 App 的原生桥（plugins/rb_lan/ios/Classes/RbLanClient.m）。
///
/// 原生层负责：VPIO 全双工采集/播放 + UDP 48k PCM 收发 + 抖动缓冲；
/// Dart 只负责界面、参数和展示原生上抛的事件（1 秒一次的 stats 等）。
class RbLan {
  RbLan._();
  static final RbLan instance = RbLan._();

  static const MethodChannel _ch = MethodChannel('rb_lan');
  final StreamController<Map<String, dynamic>> _events =
      StreamController<Map<String, dynamic>>.broadcast();
  bool _hooked = false;

  /// 原生事件：type = stats / hello / voice / mode / reset / status / error / log / state
  Stream<Map<String, dynamic>> get events => _events.stream;

  void _hook() {
    if (_hooked) return;
    _hooked = true;
    _ch.setMethodCallHandler((MethodCall call) async {
      if (call.method == 'event') {
        final dynamic a = call.arguments;
        if (a is Map) {
          final Map<String, dynamic> ev = <String, dynamic>{};
          final dynamic data = a['data'];
          if (data is Map) ev.addAll(Map<String, dynamic>.from(data));
          ev['type'] = (a['type'] ?? '').toString();
          if (!_events.isClosed) _events.add(ev);
        }
      }
      return null;
    });
  }

  Future<Map<String, dynamic>> start({
    required String host,
    required int port,
    required String voice,
    required String mode,
    required double gain,
    required bool speaker,
  }) async {
    _hook();
    try {
      final dynamic r = await _ch.invokeMethod('start', <String, dynamic>{
        'host': host,
        'port': port,
        'voice': voice,
        'mode': mode,
        'gain': gain,
        'speaker': speaker,
      });
      if (r is Map) return Map<String, dynamic>.from(r);
      return <String, dynamic>{'ok': false, 'error': '原生返回异常'};
    } catch (e) {
      return <String, dynamic>{'ok': false, 'error': '$e'};
    }
  }

  Future<void> stop() async {
    try {
      await _ch.invokeMethod('stop');
    } catch (_) {}
  }

  Future<void> setVoice(String id) async {
    try {
      await _ch.invokeMethod('setVoice', <String, dynamic>{'id': id});
    } catch (_) {}
  }

  Future<void> setMode(String mode) async {
    try {
      await _ch.invokeMethod('setMode', <String, dynamic>{'mode': mode});
    } catch (_) {}
  }

  Future<void> setGain(double gain) async {
    try {
      await _ch.invokeMethod('setGain', <String, dynamic>{'gain': gain});
    } catch (_) {}
  }

  Future<void> setSpeaker(bool on) async {
    try {
      await _ch.invokeMethod('setSpeaker', <String, dynamic>{'on': on});
    } catch (_) {}
  }

  Future<void> setTalking(bool on) async {
    try {
      await _ch.invokeMethod('setTalking', <String, dynamic>{'on': on});
    } catch (_) {}
  }
}