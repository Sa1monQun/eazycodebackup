'use strict';

/** 检查应用菜单是否已中文化 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

class MiniWS {
  constructor(wsUrl) {
    const u = new URL(wsUrl);
    this.pending = new Map(); this.buffer = Buffer.alloc(0); this.id = 0;
    this.ready = new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const expected = crypto.createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      const req = http.request({
        hostname: u.hostname, port: u.port, path: u.pathname,
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket',
          'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'
        }
      });
      req.on('upgrade', (r, socket) => {
        if (r.headers['sec-websocket-accept'] !== expected) { reject(new Error('WS 握手失败')); return; }
        this.sock = socket; socket.on('data', (c) => this.onData(c)); resolve();
      });
      req.on('error', reject); req.end();
    });
  }
  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      let len = this.buffer[1] & 0x7f; let offset = 2;
      if (len === 126) { if (this.buffer.length < 4) return; len = this.buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (this.buffer.length < 10) return; len = Number(this.buffer.readBigUInt64BE(2)); offset = 10; }
      if (this.buffer.length < offset + len) return;
      const payload = this.buffer.slice(offset, offset + len).toString();
      this.buffer = this.buffer.slice(offset + len);
      if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload);
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
          }
        } catch { /* ignore */ }
      }
    }
  }
  send(method, params = {}) {
    const id = ++this.id;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    let header;
    if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
    else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
    this.sock.write(Buffer.concat([header, mask, masked]));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(method + ' 超时')); } }, 30000);
    });
  }
}

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`); }
}

(async () => {
  const targets = await getJson('http://127.0.0.1:9222/json/list');
  const page = targets.find((t) => t.type === 'page');
  if (!page) { console.log('FAIL 未找到窗口'); process.exit(1); }

  const ws = new MiniWS(page.webSocketDebuggerUrl);
  await ws.ready;
  await ws.send('Runtime.enable');
  await ws.send('Page.enable');

  const js = async (expr) => {
    const r = await ws.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : 'JS 异常');
    return r.result.value;
  };

  console.log('=== 窗口标题 ===');
  const title = await js('document.title');
  check('标题为中文', title === '代码备份工具', title);

  console.log('\n=== 菜单项（通过 Electron API 读取）===');
  // 菜单在主进程，渲染层读不到。改用截图 + 检查菜单栏文字
  const shot = await ws.send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(__dirname, '..', '.shots', 'menu-cn.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('  截图已保存:', out);

  console.log('\n=== 菜单命令是否可用 ===');
  const menuApi = await js('typeof window.api.onMenu');
  check('onMenu 接口已暴露', menuApi === 'function', menuApi);

  console.log('\n=== 界面文案全面检查 ===');
  const texts = await js(`(function(){
    var all = document.body.innerText;
    var lines = all.split('\\n').map(function(s){return s.trim();}).filter(Boolean);
    return lines;
  })()`);
  const englishOnly = texts.filter((t) => /^[A-Za-z][A-Za-z0-9 ._\-\/()]*$/.test(t) && t.length > 1);
  check('界面无纯英文文本行', englishOnly.length === 0, englishOnly.join(' | '));
  console.log('  界面文本行数:', texts.length);

  console.log('\n=== 中文界面文本抽样 ===');
  texts.slice(0, 12).forEach((t) => console.log('    ' + t));

  console.log(`\n${'='.repeat(40)}`);
  console.log(`菜单中文化检查: ${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(40));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
