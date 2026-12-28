Pod::Spec.new do |s|
  s.name             = 'rb_lan'
  s.version          = '1.0.0'
  s.summary          = 'Local Wi-Fi voice-server client: VPIO capture/playback + UDP PCM'
  s.description      = '本地服务器 App 的原生层：VoiceProcessingIO 全双工采集/播放 + UDP 48k PCM 收发 + 抖动缓冲'
  s.homepage         = 'https://github.com/black9119/v6.0'
  s.license          = { :type => 'MIT' }
  s.author           = { 'black9119' => 'dev@local' }
  s.source           = { :path => '.' }
  s.source_files     = 'Classes/**/*.{h,m}'
  s.public_header_files = 'Classes/**/*.h'
  s.ios.deployment_target = '12.0'
  s.dependency 'Flutter'
  s.frameworks       = 'AVFoundation', 'AudioToolbox', 'CoreAudio', 'Foundation'
  s.requires_arc     = true
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end