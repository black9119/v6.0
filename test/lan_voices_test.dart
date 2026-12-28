import 'package:flutter_test/flutter_test.dart';
import 'package:local_voice_server/voices.dart';

void main() {
  test('音色表 24 个，id 唯一且符合服务器 mv_<短名> 规则', () {
    expect(kLanVoices.length, 24);
    final Set<String> ids = kLanVoices.map((LanVoice v) => v.id).toSet();
    expect(ids.length, 24);
    for (final LanVoice v in kLanVoices) {
      expect(RegExp(r'^mv_[a-z0-9_]+$').hasMatch(v.id), isTrue, reason: v.id);
      expect(v.name.isNotEmpty, isTrue);
      expect(lanVoiceName(v.id), v.name);
    }
    expect(ids.contains('mv_yuqian'), isTrue);
    expect(ids.contains('mv_gdg'), isTrue);
  });

  test('未知 id 回退显示短名', () {
    expect(lanVoiceName('mv_unknown01'), 'unknown01');
    expect(lanVoiceName(''), '原声');
  });
}
