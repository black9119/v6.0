'use strict';
/**
 * 图形面板的 HTTP + WebSocket 服务（零依赖，不用 npm 装东西）。
 *
 *   GET  /                 面板页面
 *   GET  /api/state        全量快照
 *   GET  /api/voices       音色列表
 *   POST /api/action       操作（session.voice / session.mode / session.kick / route.addPort / route.configure ...）
 *   WS   /ws               每秒推送一次快照 + 实时事件
 *
 * 安全：默认只绑 127.0.0.1，面板只有本机能打开。
 * 想让同一局域网的另一台电脑看，启动时加 --panel-host 0.0.0.0 --panel-token 一个随机口令。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.allocUnsafe(2);
    head[0] = 0x81;
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.allocUnsafe(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
  }
  return Buffer.concat([head, payload]);
}

function readJsonBody(req, cb) {
  let data = '';
  let tooBig = false;
  req.on('data', (c) => {
    data += c;
    if (data.length > 65536) { tooBig = true; req.destroy(); }
  });
  req.on('end', () => {
    if (tooBig) return cb(new Error('body too large'));
    try { cb(null, data ? JSON.parse(data) : {}); } catch (e) { cb(e); }
  });
  req.on('error', (e) => cb(e));
}

class PanelServer {
  constructor(cfg, hub) {
    this.cfg = cfg;
    this.hub = hub;
    this.clients = new Set();
    this.server = null;
    this.indexPath = path.join(__dirname, 'index.html');
    this.requests = 0;
  }

  start() {
    const self = this;
    this.server = http.createServer((req, res) => this._onRequest(req, res));
    this.server.on('upgrade', (req, socket) => this._onUpgrade(req, socket));
    this.server.on('error', (e) => this.hub.warn('面板服务出错: ' + (e && e.message || e)));
    this.server.listen(this.cfg.panelPort, this.cfg.panelHost, () => {
      const host = this.cfg.panelHost === '0.0.0.0' ? '127.0.0.1' : this.cfg.panelHost;
      this.hub.log('图形面板 http://' + host + ':' + this.cfg.panelPort + (this.cfg.panelToken ? '?t=' + this.cfg.panelToken.slice(0, 4) + '…' : ''));
      this.hub.emit('panel', { port: this.cfg.panelPort });
    });
    // 快照推送
    this.timer = setInterval(() => {
      if (!this.clients.size) return;
      const snap = this.hub.snapshot();
      const msg = wsFrame(JSON.stringify({ type: 'state', data: snap }));
      for (const c of this.clients) {
        try { c.write(msg); } catch (_) { this.clients.delete(c); }
      }
    }, 1000);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  _authorized(req) {
    if (this.cfg.panelHost === '127.0.0.1' || this.cfg.panelHost === 'localhost') return true;
    if (!this.cfg.panelToken) return false;
    const u = new URL(req.url, 'http://x');
    return u.searchParams.get('t') === this.cfg.panelToken;
  }

  _onRequest(req, res) {
    this.requests++;
    const self = this;
    if (!this._authorized(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('需要 panel-token');
      return;
    }
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const json = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length, 'cache-control': 'no-store' });
      res.end(b);
    };
    if (p === '/' || p === '/index.html') {
      fs.readFile(this.indexPath, (err, buf) => {
        if (err) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('index.html 缺失'); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(buf);
      });
      return;
    }
    if (p === '/api/state') { json(200, this.hub.snapshot()); return; }
    if (p === '/api/voices') {
      json(200, { voices: this.hub.pool.listVoices(), current: this.cfg.defaultVoice });
      return;
    }
    if (p === '/api/action' && req.method === 'POST') {
      readJsonBody(req, (err, obj) => {
        if (err) { json(400, { ok: false, error: '请求体解析失败' }); return; }
        let r;
        try { r = self.hub.action(String(obj.action || ''), obj.args || obj); }
        catch (e) { r = { ok: false, error: e && e.message || String(e) }; }
        json(200, r || { ok: true });
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }

  _onUpgrade(req, socket) {
    if (!this._authorized(req)) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    this.clients.add(socket);
    socket.on('data', (buf) => {
      // 只需处理 close / ping，正常操作走 HTTP POST
      const op = buf[0] & 0x0f;
      if (op === 0x8) { try { socket.end(); } catch (_) {} this.clients.delete(socket); }
      else if (op === 0x9) { try { socket.write(Buffer.from([0x8a, 0x00])); } catch (_) {} }
    });
    socket.on('close', () => this.clients.delete(socket));
    socket.on('error', () => this.clients.delete(socket));
    // 首包：立即推一次全量，避免等 1 秒
    try { socket.write(wsFrame(JSON.stringify({ type: 'state', data: this.hub.snapshot() }))); } catch (_) {}
    this.hub.emit('panel', { clients: this.clients.size });
  }

  stop() {
    clearInterval(this.timer);
    for (const c of this.clients) { try { c.destroy(); } catch (_) {} }
    this.clients.clear();
    if (this.server) { try { this.server.close(); } catch (_) {} }
  }
}

module.exports = { PanelServer };
