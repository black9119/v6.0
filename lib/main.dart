import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:rb_lan/rb_lan.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'voices.dart';

const String kBuildTag = 'v600+1'; // v6.0.0：本地服务器（手机端客户端）

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const LanApp());
}

// ---------------- 配色 ----------------
const Color kBg = Color(0xFF0B0D11);
const Color kCard = Color(0xFF15181E);
const Color kCard2 = Color(0xFF1E222B);
const Color kAccent = Color(0xFF2F7BFF);
const Color kGreen = Color(0xFF33D17A);
const Color kOrange = Color(0xFFFFA94D);
const Color kRed = Color(0xFFFF5C5C);
const Color kDim = Color(0xFF8A8F98);
const Color kLine = Color(0xFF262B35);

class LanApp extends StatelessWidget {
  const LanApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '本地服务器',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        useMaterial3: false,
        brightness: Brightness.dark,
        scaffoldBackgroundColor: kBg,
        primaryColor: kAccent,
        splashFactory: NoSplash.splashFactory,
        highlightColor: Colors.transparent,
        colorScheme: const ColorScheme.dark(
          primary: kAccent,
          secondary: kAccent,
          surface: kCard,
          background: kBg,
        ),
        snackBarTheme: const SnackBarThemeData(
          backgroundColor: kCard2,
          contentTextStyle: TextStyle(color: Colors.white, fontSize: 14),
        ),
      ),
      home: const LanPage(),
    );
  }
}

class LanPage extends StatefulWidget {
  const LanPage({super.key});

  @override
  State<LanPage> createState() => _LanPageState();
}

class _LanPageState extends State<LanPage> {
  // ---- 设置 ----
  final TextEditingController _hostCtrl = TextEditingController(text: '192.168.1.100');
  final TextEditingController _portCtrl = TextEditingController(text: '9500');
  static const String _kHost = 'lan_host';
  static const String _kPort = 'lan_port';
  static const String _kVoice = 'lan_voice';
  static const String _kGain = 'lan_gain';
  static const String _kSpeaker = 'lan_speaker';
  static const String _kBypass = 'lan_bypass';

  String _voiceId = 'mv_yuqian';
  double _gain = 1.0;
  bool _speaker = false;
  bool _bypass = false;

  // ---- 运行态 ----
  bool _connected = false;
  bool _talking = false;
  bool _starting = false;
  Map<String, dynamic> _stats = <String, dynamic>{};
  final List<String> _logs = <String>[];
  StreamSubscription<Map<String, dynamic>>? _sub;

  @override
  void initState() {
    super.initState();
    _loadPrefs();
    _sub = RbLan.instance.events.listen(_onEvent);
    _log('本地服务器 $kBuildTag 就绪');
  }

  @override
  void dispose() {
    _sub?.cancel();
    RbLan.instance.stop();
    _hostCtrl.dispose();
    _portCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadPrefs() async {
    final SharedPreferences p = await SharedPreferences.getInstance();
    final String host = p.getString(_kHost) ?? '';
    if (mounted) {
      setState(() {
        if (host.isNotEmpty) _hostCtrl.text = host;
        _portCtrl.text = (p.getString(_kPort) ?? '9500');
        _voiceId = p.getString(_kVoice) ?? 'mv_yuqian';
        _gain = (p.getDouble(_kGain) ?? 1.0).clamp(0.0, 2.0).toDouble();
        _speaker = p.getBool(_kSpeaker) ?? false;
        _bypass = p.getBool(_kBypass) ?? false;
      });
    }
  }

  Future<void> _savePrefs() async {
    final SharedPreferences p = await SharedPreferences.getInstance();
    await p.setString(_kHost, _hostCtrl.text.trim());
    await p.setString(_kPort, _portCtrl.text.trim());
    await p.setString(_kVoice, _voiceId);
    await p.setDouble(_kGain, _gain);
    await p.setBool(_kSpeaker, _speaker);
    await p.setBool(_kBypass, _bypass);
  }

  String _now() {
    final DateTime t = DateTime.now();
    String two(int v) => v.toString().padLeft(2, '0');
    return '${two(t.hour)}:${two(t.minute)}:${two(t.second)}';
  }

  void _log(String msg) {
    if (!mounted) return;
    setState(() {
      _logs.insert(0, '${_now()}  $msg');
      if (_logs.length > 40) _logs.removeRange(40, _logs.length);
    });
  }

  // ---------------- 原生事件 ----------------
  void _onEvent(Map<String, dynamic> e) {
    final String type = (e['type'] ?? '').toString();
    switch (type) {
      case 'stats':
        if (mounted) setState(() => _stats = e);
        break;
      case 'hello':
        final Object? modes = e['mode'];
        if (modes is String) {
          final bool srvBypass = modes == 'bypass';
          if (srvBypass != _bypass && mounted) {
            setState(() => _bypass = srvBypass);
            _savePrefs();
          }
        }
        _log('服务器握手成功：模式 $modes，steps ${e['steps']}，音色 ${e['voice']}');
        break;
      case 'voice':
        if (e['ok'] == true) {
          _log('音色已切换：${lanVoiceName((e['voice'] ?? '').toString())}');
        } else {
          _log('切音色失败：${e['error'] ?? e}');
        }
        break;
      case 'mode':
        if (e['mode'] is String && mounted) {
          setState(() => _bypass = e['mode'] == 'bypass');
        }
        if (e['ok'] == true) {
          _log('模式：${e['mode'] == 'bypass' ? '原声直通' : 'PC 模型变声'}');
        } else {
          _log('切模式失败：${e['error'] ?? e}');
        }
        break;
      case 'reset':
        break;
      case 'status':
        _log((e['msg'] ?? '').toString());
        break;
      case 'error':
        _log('服务器错误：${e['msg'] ?? e}');
        break;
      case 'log':
        _log((e['msg'] ?? '').toString());
        break;
      case 'state':
        if (e['state'] == 'disconnected' && _connected) {
          if (mounted) setState(() => _connected = false);
        }
        break;
      default:
        break;
    }
  }

  // ---------------- 操作 ----------------
  Future<void> _toggleConnect() async {
    if (_starting) return;
    if (_connected) {
      await RbLan.instance.stop();
      if (mounted) {
        setState(() {
          _connected = false;
          _talking = false;
          _stats = <String, dynamic>{};
        });
      }
      _log('已断开');
      return;
    }
    final String host = _hostCtrl.text.trim();
    final int? port = int.tryParse(_portCtrl.text.trim());
    if (host.isEmpty || port == null || port <= 0 || port > 65535) {
      _log('请填写正确的服务器地址和端口（例：192.168.1.100  9500）');
      return;
    }
    FocusScope.of(context).unfocus();
    await _savePrefs();
    setState(() => _starting = true);
    final Map<String, dynamic> r = await RbLan.instance.start(
      host: host,
      port: port,
      voice: _voiceId,
      mode: _bypass ? 'bypass' : 'meanvc2',
      gain: _gain,
      speaker: _speaker,
    );
    if (!mounted) return;
    setState(() => _starting = false);
    if (r['ok'] == true) {
      setState(() => _connected = true);
      _log('正在连接 $host:$port …');
      _log('先按住下面的按钮说一句话；记得戴耳机，外放会啸叫');
    } else {
      _log('连接失败：${r['error'] ?? '未知错误'}');
    }
  }

  Future<void> _pickVoice() async {
    final LanVoice? picked = await showModalBottomSheet<LanVoice>(
      context: context,
      backgroundColor: kCard,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (BuildContext ctx) {
        return SafeArea(
          child: SizedBox(
            height: MediaQuery.of(ctx).size.height * 0.62,
            child: Column(
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 14, 18, 6),
                  child: Row(
                    children: <Widget>[
                      const Text('选择音色（PC 端变声）',
                          style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600)),
                      const Spacer(),
                      Text('${kLanVoices.length} 个', style: const TextStyle(color: kDim, fontSize: 13)),
                    ],
                  ),
                ),
                const Divider(height: 1, color: kLine),
                Expanded(
                  child: ListView.builder(
                    itemCount: kLanVoices.length,
                    itemBuilder: (BuildContext c, int i) {
                      final LanVoice v = kLanVoices[i];
                      final bool sel = v.id == _voiceId;
                      return ListTile(
                        dense: true,
                        title: Text(v.name,
                            style: TextStyle(
                                fontSize: 16,
                                color: sel ? kAccent : Colors.white,
                                fontWeight: sel ? FontWeight.w600 : FontWeight.w400)),
                        subtitle: Text(v.id, style: const TextStyle(fontSize: 11, color: kDim)),
                        trailing: sel ? const Icon(Icons.check, color: kAccent, size: 20) : null,
                        onTap: () => Navigator.of(ctx).pop(v),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
    if (picked == null) return;
    setState(() {
      _voiceId = picked.id;
      _bypass = false;
    });
    await _savePrefs();
    _log('选择音色：${picked.name}');
    if (_connected) {
      await RbLan.instance.setMode('meanvc2');
      await RbLan.instance.setVoice(picked.id);
    }
  }

  Future<void> _toggleBypass(bool v) async {
    setState(() => _bypass = v);
    await _savePrefs();
    if (_connected) {
      await RbLan.instance.setMode(v ? 'bypass' : 'meanvc2');
      if (!v) await RbLan.instance.setVoice(_voiceId);
    }
    _log(v ? '直通测试：服务器原样回传（不变声）' : '模型变声：${lanVoiceName(_voiceId)}');
  }

  Future<void> _onGain(double v) async {
    setState(() => _gain = v);
    await RbLan.instance.setGain(v);
    await _savePrefs();
  }

  Future<void> _toggleSpeaker(bool v) async {
    setState(() => _speaker = v);
    await RbLan.instance.setSpeaker(v);
    await _savePrefs();
    if (v) _log('已开免提：建议戴耳机或降低音量，避免啸叫');
  }

  void _pttDown() {
    if (!_connected || _talking) return;
    HapticFeedback.selectionClick();
    setState(() => _talking = true);
    RbLan.instance.setTalking(true);
  }

  void _pttUp() {
    if (!_talking) return;
    setState(() => _talking = false);
    RbLan.instance.setTalking(false);
  }

  // ---------------- 小工具 ----------------
  double _num(String k, [double d = 0]) {
    final Object? v = _stats[k];
    if (v is num) return v.toDouble();
    return d;
  }

  Widget _card({required Widget child, EdgeInsets? padding}) {
    return Container(
      width: double.infinity,
      padding: padding ?? const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: kCard,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: kLine, width: 0.6),
      ),
      child: child,
    );
  }

  Widget _sectionTitle(String text, {String? trailing}) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 18, 4, 8),
      child: Row(
        children: <Widget>[
          Text(text, style: const TextStyle(fontSize: 13, color: kDim, letterSpacing: 0.5)),
          const Spacer(),
          if (trailing != null) Text(trailing, style: const TextStyle(fontSize: 12, color: kDim)),
        ],
      ),
    );
  }

  Widget _textField({
    required TextEditingController ctrl,
    required String hint,
    int? maxLength,
    TextAlign align = TextAlign.left,
  }) {
    return TextField(
      controller: ctrl,
      enabled: !_connected,
      keyboardType: TextInputType.number,
      textAlign: align,
      maxLength: maxLength,
      style: const TextStyle(fontSize: 16, color: Colors.white, fontFamily: 'Menlo'),
      decoration: InputDecoration(
        counterText: '',
        hintText: hint,
        hintStyle: const TextStyle(color: kDim, fontSize: 14),
        filled: true,
        fillColor: _connected ? kCard2.withOpacity(0.5) : kCard2,
        contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
        enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: const BorderSide(color: kLine)),
        disabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: const BorderSide(color: kLine)),
        focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: const BorderSide(color: kAccent, width: 1.2)),
      ),
    );
  }

  Widget _statBox(String label, String value, {Color? color}) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 9, horizontal: 4),
        decoration: BoxDecoration(color: kCard2, borderRadius: BorderRadius.circular(10)),
        child: Column(
          children: <Widget>[
            Text(value, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: color ?? Colors.white, fontFamily: 'Menlo')),
            const SizedBox(height: 2),
            Text(label, style: const TextStyle(fontSize: 11, color: kDim)),
          ],
        ),
      ),
    );
  }

  // ---------------- 界面 ----------------
  @override
  Widget build(BuildContext context) {
    final double rtt = _num('rttMs');
    final double rtf = _num('srvRtf');
    final double bufMs = _num('bufMs');
    final int lost = _num('lostPkts').round();
    final int under = _num('underruns').round();
    final int tx = _num('txPkts').round();
    final int rx = _num('rxPkts').round();
    final bool haveStats = _stats.isNotEmpty;

    Color rtfColor = kDim;
    if (haveStats && rtf > 0) {
      rtfColor = rtf < 0.9 ? kGreen : (rtf < 1.05 ? kOrange : kRed);
    }

    return Scaffold(
      backgroundColor: kBg,
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 28),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              // ---------- 标题 ----------
              Row(
                children: <Widget>[
                  Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(11),
                      gradient: const LinearGradient(colors: <Color>[Color(0xFF2F7BFF), Color(0xFF6A4DFF)]),
                    ),
                    child: const Icon(Icons.lan, color: Colors.white, size: 22),
                  ),
                  const SizedBox(width: 11),
                  const Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text('本地服务器', style: TextStyle(fontSize: 21, fontWeight: FontWeight.w700, color: Colors.white)),
                      SizedBox(height: 1),
                      Text('手机采集 → 同一 WiFi 的 PC 变声 → 手机回放', style: TextStyle(fontSize: 12, color: kDim)),
                    ],
                  ),
                  const Spacer(),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                    decoration: BoxDecoration(color: kCard2, borderRadius: BorderRadius.circular(8)),
                    child: const Text(kBuildTag, style: TextStyle(fontSize: 11, color: kDim, fontFamily: 'Menlo')),
                  ),
                ],
              ),
              const SizedBox(height: 14),

              // ---------- 连接 ----------
              _card(
                child: Column(
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Expanded(flex: 5, child: _textField(ctrl: _hostCtrl, hint: 'PC 的 WiFi IP，如 192.168.1.100')),
                        const SizedBox(width: 8),
                        Expanded(flex: 2, child: _textField(ctrl: _portCtrl, hint: '9500', maxLength: 5, align: TextAlign.center)),
                      ],
                    ),
                    const SizedBox(height: 10),
                    SizedBox(
                      width: double.infinity,
                      height: 46,
                      child: ElevatedButton(
                        onPressed: _starting ? null : _toggleConnect,
                        style: ElevatedButton.styleFrom(
                          backgroundColor: _connected ? kCard2 : kAccent,
                          foregroundColor: _connected ? kRed : Colors.white,
                          elevation: 0,
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                        ),
                        child: Text(
                          _starting ? '连接中…' : (_connected ? '断开连接' : '连接服务器'),
                          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
                        ),
                      ),
                    ),
                    const Padding(
                      padding: EdgeInsets.only(top: 9),
                      child: Text(
                        'PC 端运行 server.js 后，窗口第一行会显示本机 IP；手机和 PC 必须在同一 WiFi。',
                        style: TextStyle(fontSize: 11.5, color: kDim, height: 1.4),
                      ),
                    ),
                  ],
                ),
              ),

              // ---------- 音色 ----------
              _sectionTitle('变声设置', trailing: _connected ? '已连接，可实时切换' : '未连接时先选好'),
              _card(
                padding: const EdgeInsets.fromLTRB(14, 6, 8, 10),
                child: Column(
                  children: <Widget>[
                    Opacity(
                      opacity: _bypass ? 0.35 : 1.0,
                      child: InkWell(
                        onTap: _bypass ? null : _pickVoice,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Row(
                            children: <Widget>[
                              const Text('音色', style: TextStyle(fontSize: 15, color: Colors.white)),
                              const SizedBox(width: 12),
                              Expanded(
                                child: Text(
                                  lanVoiceName(_voiceId),
                                  textAlign: TextAlign.right,
                                  style: const TextStyle(fontSize: 16, color: kAccent, fontWeight: FontWeight.w600),
                                ),
                              ),
                              const Icon(Icons.chevron_right, color: kDim),
                            ],
                          ),
                        ),
                      ),
                    ),
                    const Divider(height: 1, color: kLine),
                    Padding(
                      padding: const EdgeInsets.only(top: 8, right: 6),
                      child: Row(
                        children: <Widget>[
                          const Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text('直通测试（原声不变声）', style: TextStyle(fontSize: 15, color: Colors.white)),
                                SizedBox(height: 2),
                                Text('服务器原样回传，用来先确认麦克风/WiFi/回放链路', style: TextStyle(fontSize: 11.5, color: kDim)),
                              ],
                            ),
                          ),
                          Switch(value: _bypass, onChanged: _toggleBypass, activeColor: kAccent),
                        ],
                      ),
                    ),
                  ],
                ),
              ),

              // ---------- 说话 ----------
              _sectionTitle('说话', trailing: _connected ? '按住说话 · 松手播完尾音' : '先连接服务器'),
              _card(
                padding: const EdgeInsets.fromLTRB(14, 16, 14, 14),
                child: Column(
                  children: <Widget>[
                    Listener(
                      onPointerDown: (_) => _pttDown(),
                      onPointerUp: (_) => _pttUp(),
                      onPointerCancel: (_) => _pttUp(),
                      child: AnimatedContainer(
                        duration: const Duration(milliseconds: 90),
                        width: double.infinity,
                        height: 92,
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(16),
                          color: !_connected
                              ? kCard2
                              : (_talking ? kAccent : kAccent.withOpacity(0.16)),
                          border: Border.all(color: _connected ? kAccent : kLine, width: _talking ? 0 : 1),
                          boxShadow: _talking ? <BoxShadow>[BoxShadow(color: kAccent.withOpacity(0.45), blurRadius: 22, spreadRadius: 1)] : null,
                        ),
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: <Widget>[
                            Icon(_talking ? Icons.graphic_eq : Icons.mic, color: _connected ? Colors.white : kDim, size: 30),
                            const SizedBox(height: 5),
                            Text(
                              !_connected ? '未连接' : (_talking ? '正在说话…松开结束' : '按住说话'),
                              style: TextStyle(
                                fontSize: 16,
                                fontWeight: FontWeight.w600,
                                color: _connected ? Colors.white : kDim,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 14),
                    Row(
                      children: <Widget>[
                        const Icon(Icons.volume_up, size: 18, color: kDim),
                        const SizedBox(width: 6),
                        const Text('监听音量', style: TextStyle(fontSize: 13, color: kDim)),
                        Expanded(
                          child: Slider(
                            value: _gain,
                            min: 0.0,
                            max: 2.0,
                            divisions: 20,
                            activeColor: kAccent,
                            inactiveColor: kLine,
                            onChanged: _onGain,
                          ),
                        ),
                        SizedBox(
                          width: 40,
                          child: Text(_gain.toStringAsFixed(1), style: const TextStyle(fontSize: 13, color: Colors.white, fontFamily: 'Menlo')),
                        ),
                      ],
                    ),
                    Row(
                      children: <Widget>[
                        const Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Text('免提（扬声器）', style: TextStyle(fontSize: 15, color: Colors.white)),
                              SizedBox(height: 2),
                              Text('默认听筒。外放会啸叫，测试请戴耳机', style: TextStyle(fontSize: 11.5, color: kDim)),
                            ],
                          ),
                        ),
                        Switch(value: _speaker, onChanged: _toggleSpeaker, activeColor: kAccent),
                      ],
                    ),
                  ],
                ),
              ),

              // ---------- 状态 ----------
              _sectionTitle('状态'),
              _card(
                child: Column(
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        _statBox('链路', _connected ? '已连接' : '未连接', color: _connected ? kGreen : kDim),
                        const SizedBox(width: 8),
                        _statBox('往返 RTT', haveStats ? '${rtt.round()} ms' : '—'),
                        const SizedBox(width: 8),
                        _statBox('服务器负载 RTF', haveStats ? rtf.toStringAsFixed(2) : '—', color: rtfColor),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: <Widget>[
                        _statBox('播放缓冲', haveStats ? '${bufMs.round()} ms' : '—'),
                        const SizedBox(width: 8),
                        _statBox('丢包', haveStats ? '$lost' : '—', color: lost > 0 ? kOrange : null),
                        const SizedBox(width: 8),
                        _statBox('欠载', haveStats ? '$under' : '—', color: under > 3 ? kOrange : null),
                        const SizedBox(width: 8),
                        _statBox('收/发', haveStats ? '$rx/$tx' : '—'),
                      ],
                    ),
                    const SizedBox(height: 10),
                    const Row(
                      children: <Widget>[
                        Icon(Icons.info_outline, size: 13, color: kDim),
                        SizedBox(width: 5),
                        Expanded(
                          child: Text(
                            'RTF 是服务器「推理耗时 ÷ 音频时长」，<1 才能跟得上实时；≥1 会越积越慢、出现断句。',
                            style: TextStyle(fontSize: 11.5, color: kDim, height: 1.4),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),

              // ---------- 日志 ----------
              _sectionTitle('日志', trailing: '${_logs.length} 条'),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(color: kCard, borderRadius: BorderRadius.circular(14), border: Border.all(color: kLine, width: 0.6)),
                child: _logs.isEmpty
                    ? const Text('（空）', style: TextStyle(color: kDim, fontSize: 12))
                    : Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: _logs.take(14).map((String l) {
                          return Padding(
                            padding: const EdgeInsets.symmetric(vertical: 2),
                            child: Text(l, style: const TextStyle(fontSize: 11.5, color: Color(0xFFB8BEC9), fontFamily: 'Menlo', height: 1.35)),
                          );
                        }).toList(),
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}