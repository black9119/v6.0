/// MeanVC2 明星音色表（与 pc-server/models/spk_<短名>.f32、v5.0 端侧音色表一致）。
///
/// 6.0 的变声在 PC 服务器上做，手机端只需要音色 id 和中文名；
/// 顺序沿用 5.0 globals.dart 的 meanvc2VoiceModels。
class LanVoice {
  final String id;
  final String name;
  const LanVoice(this.id, this.name);
}

const List<LanVoice> kLanVoices = <LanVoice>[
  LanVoice('mv_yuqian', '于谦'),
  LanVoice('mv_gdg', '郭德纲'),
  LanVoice('mv_linzhiling', '林志玲'),
  LanVoice('mv_zhangzhaozhong', '张召忠'),
  LanVoice('mv_zhaozhongxiang', '赵忠祥'),
  LanVoice('mv_zhaobenshan', '赵本山'),
  LanVoice('mv_zhaoliying', '赵丽颖'),
  LanVoice('mv_huge', '胡歌'),
  LanVoice('mv_guyue', '古月'),
  LanVoice('mv_yueyunpeng', '岳云鹏'),
  LanVoice('mv_wangyin', '王垠'),
  LanVoice('mv_chenzhen', '陈震'),
  LanVoice('mv_zhangyimou', '张艺谋'),
  LanVoice('mv_liangjingru', '梁静茹'),
  LanVoice('mv_wangxinling', '王心凌'),
  LanVoice('mv_haixia', '海霞'),
  LanVoice('mv_hejiong', '何炅'),
  LanVoice('mv_sabeining', '撒贝宁'),
  LanVoice('mv_zhoutao', '周涛'),
  LanVoice('mv_dongqing', '董卿'),
  LanVoice('mv_zhangjiayi', '张嘉译'),
  LanVoice('mv_liangchaowei', '梁朝伟'),
  LanVoice('mv_zhangmanyu', '张曼玉'),
  LanVoice('mv_liujialing', '刘嘉玲'),
];

String lanVoiceName(String id) {
  for (final LanVoice v in kLanVoices) {
    if (v.id == id) return v.name;
  }
  if (id.startsWith('mv_')) return id.substring(3);
  return id.isEmpty ? '原声' : id;
}