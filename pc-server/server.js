#!/usr/bin/env node
/**
 * 本地变声服务器（iOS「本地服务器」App 的 PC 端）— 6.0 图形面板版
 * ============================================================
 * 架构（一条线路一个适配器，会话与线路解耦）：
 *
 *   手机 ─┬─ LAN-UDP  ──┐
 *         └─ Zego 中继 ─┤→  Hub（会话表 / 并发上限 / 统计）
 *                        │
 *                        └→ Session（一路音频）
 *                             48k→16k → MeanVC2 流式推理 → 16k→48k
 *                           ← 同一线路原路回传
 *
 * 图形面板：启动后浏览器打开 http://127.0.0.1:9600
 *
 * 用法：
 *   node server.js                       默认：UDP 9500 + 面板 9600 + mv_yuqian + 3 步
 *   node server.js --bypass              不加载模型，原声直通（先验链路）
 *   node server.js --steps 1             慢机器上更快
 *   node server.js --ports 9500,9501     一次监听多个端口（多台手机分散接入）
 *   node server.js --no-panel            只要命令行，不开面板
 *   node server.js --duplex              对讲模式：两台手机自动配对互转（不变声，用来先验「手机↔PC↔手机」）
 *   node server.js --duplex --bypass     对讲 + 不加载模型，最轻的一套，量延迟用
 * 协议见 PROTOCOL.md；配置见 config.example.json。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseArgs, num, readConfig } = require('./core/util');
const { EnginePool } = require('./core/engine');
const { Hub } = require('./core/hub');
const { LanRoute } = require('./routes/lan_udp');
const { ZegoRoute } = require('./routes/zego_relay');
const { PanelServer } = require('./panel/server');

// ------------------------------------------------------------------ 参数
const ARGS = parseArgs(process.argv.slice(2));
const CFG_FILE = typeof ARGS.config === 'string' ? ARGS.config : 'config.json';
const loaded = readConfig(CFG_FILE);
const raw = loaded.data || {};
const seg = (k) => (raw[k] && typeof raw[k] === 'object' ? raw[k] : {});

const voiceCfg = seg('voice');
const lanCfg = seg('lan');
const zegoCfg = seg('zego');
const limitCfg = seg('limits');
const panelCfg = seg('panel');

let lanPorts = [];
if (typeof ARGS.ports === 'string') lanPorts = ARGS.ports.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0);
else if (ARGS.port) lanPorts = [parseInt(ARGS.port, 10)];
else if (Array.isArray(lanCfg.ports) && lanCfg.ports.length) lanPorts = lanCfg.ports.map((x) => parseInt(x, 10)).filter((x) => x > 0);
if (!lanPorts.length) lanPorts = [9500];

const cfg = {
  modelDir: path.resolve(__dirname, typeof ARGS.models === 'string' ? ARGS.models : 'models'),
  defaultVoice: typeof ARGS.voice === 'string' ? ARGS.voice : (voiceCfg.default || 'mv_yuqian'),
  steps: ARGS.steps ? Math.max(1, Math.min(4, parseInt(ARGS.steps, 10))) : Math.max(1, Math.min(4, num(voiceCfg.steps, 3))),
  threads: ARGS.threads ? parseInt(ARGS.threads, 10) : Math.max(1, parseInt(num(voiceCfg.threads, Math.min(4, os.cpus().length)), 10)),
  bypassOnly: !!ARGS.bypass || !!voiceCfg.bypass,
  maxLagSeconds: ARGS['max-lag'] ? parseFloat(ARGS['max-lag']) : num(voiceCfg.maxLagSeconds, 0.8),
  maxSessions: ARGS['max-sessions'] ? parseInt(ARGS['max-sessions'], 10) : Math.max(1, parseInt(num(limitCfg.maxSessions, 8), 10)),
  idleSeconds: num(limitCfg.idleSeconds, 90),
  duplex: !!ARGS.duplex || !!lanCfg.duplex,
  lanPorts: lanPorts,
  lanHost: typeof ARGS.host === 'string' ? ARGS.host : (lanCfg.host || '0.0.0.0'),
  zegoEnabled: !!zegoCfg.enabled,
  zegoAppId: num(zegoCfg.appId, 0),
  zegoAppSign: zegoCfg.appSign || '',
  zegoServer: zegoCfg.server || '',
  zegoRoomPrefix: zegoCfg.roomPrefix || 'vc_',
  zegoInPrefix: zegoCfg.inStreamPrefix || 'vc_in_',
  zegoOutPrefix: zegoCfg.outStreamPrefix || 'vc_out_',
  panelEnabled: ARGS['no-panel'] ? false : (panelCfg.enabled === false ? false : true),
  panelPort: ARGS['panel-port'] ? parseInt(ARGS['panel-port'], 10) : num(panelCfg.port, 9600),
  panelHost: typeof ARGS['panel-host'] === 'string' ? ARGS['panel-host'] : (panelCfg.host || '127.0.0.1'),
  panelToken: typeof ARGS['panel-token'] === 'string' ? ARGS['panel-token'] : '',
};

if (typeof cfg.panelToken !== 'string' || (cfg.panelHost !== '127.0.0.1' && cfg.panelHost !== 'localhost' && !cfg.panelToken)) {
  // 对外暴露但没口令 → 退回本机绑定，防止面板被局域网任意人操作
  cfg.panelHost = '127.0.0.1';
}

// ------------------------------------------------------------------ 组装
const pool = new EnginePool({ modelDir: cfg.modelDir, steps: cfg.steps, threads: cfg.threads });
pool.listVoices();

const hub = new Hub(cfg, pool);
const lan = new LanRoute(cfg, hub);
const zego = new ZegoRoute(cfg, hub, loaded._path);
hub.registerRoute(lan);
hub.registerRoute(zego);

function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const k of Object.keys(ifs)) {
    for (const a of ifs[k] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

function banner() {
  const line = '─'.repeat(64);
  console.log('');
  console.log('  本地变声服务器 6.0  ·  PC 端（图形面板版）');
  console.log('  ' + line);
  console.log('  局域网 IP   ' + (lanIPs().join('  ') || '（未连网）'));
  console.log('  手机接入    UDP ' + cfg.lanPorts.join(', ') + '  （手机 App 里填上面的 IP + 端口）');
  console.log('  工作模式    ' + (cfg.duplex
    ? '对讲（两台手机自动配对，A↔B 互转，不变声）'
    : '变声（进来的音频变声后回给同一台手机）'));
  console.log('  变声配置    ' + (cfg.bypassOnly ? '直通（未加载模型）' : cfg.defaultVoice + ' / ' + cfg.steps + ' 步 / ' + cfg.threads + ' 线程')
    + '  ·  音色 ' + pool.voices.length + ' 个');
  console.log('  并发上限    ' + cfg.maxSessions + ' 路');
  console.log('  Zego 线路   ' + (cfg.zegoEnabled ? '已启用（详见面板）' : '待启用（面板里可配置）'));
  if (cfg.panelEnabled) {
    console.log('  图形面板    http://127.0.0.1:' + cfg.panelPort + (cfg.panelToken ? '?t=' + cfg.panelToken : ''));
  } else {
    console.log('  图形面板    已关闭（--no-panel）');
  }
  console.log('  ' + line);
  console.log('');
}

// ------------------------------------------------------------------ 启动
let panel = null;

function boot() {
  lan.start();
  zego.start();

  if (cfg.panelEnabled) {
    panel = new PanelServer(cfg, hub);
    panel.start();
  }

  // 非直通模式下后台预加载模型，手机一连上就能变声
  if (!cfg.bypassOnly) {
    hub.log('预加载模型…');
    pool.load()
      .then(() => hub.log('模型就绪（' + pool.loadMs + ' ms），音色 ' + pool.voices.length + ' 个'))
      .catch((e) => hub.warn('模型加载失败: ' + (e && e.message || e)));
  }

  banner();
}

function shutdown(sig) {
  console.log('\n收到 ' + sig + '，正在退出…');
  hub.stop();
  try { lan.stop(); } catch (_) {}
  try { zego.stop(); } catch (_) {}
  if (panel) panel.stop();
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

boot();
