'use strict';
/**
 * 公共小工具：参数解析、日志、配置加载。
 */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a || a.slice(0, 2) !== '--') continue;
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n === undefined || n.slice(0, 2) === '--') out[k] = true;
    else { out[k] = n; i++; }
  }
  return out;
}

function nowMs() { return Date.now(); }

function stamp() {
  const d = new Date();
  const p = (v, n) => String(v).padStart(n || 2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
}

function num(v, d) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

/** 读取 JSON 配置；失败返回空对象并给出原因（不阻塞启动）。 */
function readConfig(file) {
  const fs = require('fs');
  const path = require('path');
  const p = path.isAbsolute(file) ? file : path.resolve(process.cwd(), file);
  if (!fs.existsSync(p)) return { _path: p, _exists: false, data: {} };
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { _path: p, _exists: true, data: data || {} };
  } catch (e) {
    return { _path: p, _exists: true, _error: e.message, data: {} };
  }
}

/** 深合并命令行覆盖到配置上（仅用于顶层字段）。 */
function pick(obj, key, fallback) {
  if (!obj) return fallback;
  const v = obj[key];
  return v === undefined || v === null ? fallback : v;
}

module.exports = { parseArgs, nowMs, stamp, num, readConfig, pick };
