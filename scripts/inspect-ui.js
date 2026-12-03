'use strict';

/** 通过 CDP 连接 Electron 窗口，截图并检查渲染层状态。 */

const http = require('http');
const fs = require('fs');
const path = require('path');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

/** 极简 WebSocket 客户端，只够发 CDP 命令 */
class MiniWS {
  constructor(wsUrl) {
    const u = new URL(wsUrl);
    this.sock = null;
    this.id = 0;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.ready = new Promise((resolve, reject) => {
      const key = require('crypto').randomBytes(16).toString('base64');
      const expected = require('crypto')
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');

      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13'
        }
      });
      req.on('upgrade', (r, socket) => {
        if (r.headers['sec-websocket-accept'] !== expected) {
          reject(new Error('WS 握手校验失败'));
          return;
        }
        this.sock = socket;
        socket.on('data', (chunk) => this.onData(chunk));
        resolve();
      });
      req.on('error', reject);
      req.end();
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      let len = this.buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buffer.length < offset + len) return;
      const payload = this.buffer.slice(offset, offset + len).toString();
      this.buffer = this.buffer.slice(offset + len);
      if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload);
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        } catch { /* 忽略非 JSON 帧 */ }
      }
    }
  }

  send(method, params = {}) {
    const id = ++this.id;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
    const mask = require('crypto').randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];

    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81; header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81; header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.sock.write(Buffer.concat([header, mask, masked]));

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(method + ' 超时'));
        }
      }, 30000);
    });
  }
}

(async () => {
  const targets = await getJson('http://127.0.0.1:9222/json/list');
  const page = targets.find((t) => t.type === 'page');
  if (!page) {
    console.log('FAIL 未找到 Electron 窗口');
    process.exit(1);
  }

  const ws = new MiniWS(page.webSocketDebuggerUrl);
  await ws.ready;
  console.log('CDP 已连接');

  await ws.send('Runtime.enable');
  await ws.send('Page.enable');

  // 检查渲染层是否有 JS 错误
  const evalJs = async (expr) => {
    const r = await ws.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : 'JS 异常');
    }
    return r.result.value;
  };

  console.log('\n=== 渲染层状态 ===');
  const title = await evalJs('document.title');
  console.log('  页面标题:', title);

  const envText = await evalJs("document.getElementById('env-status').textContent");
  const envClass = await evalJs("document.getElementById('env-status').className");
  console.log('  环境状态:', envText, '| class=' + envClass);

  const repoOpts = await evalJs("document.getElementById('b-repo-select').innerHTML");
  const optCount = (repoOpts.match(/<option/g) || []).length;
  console.log('  备份仓库下拉选项数:', optCount);
  console.log('  下拉内容预览:', repoOpts.replace(/\s+/g, ' ').slice(0, 160));

  const pullOpts = await evalJs("document.getElementById('p-repo-select').innerHTML");
  console.log('  拉取仓库下拉选项数:', (pullOpts.match(/<option/g) || []).length);

  // 切换标签页
  await evalJs("document.querySelector('[data-tab=\"pull\"]').click()");
  const pullVisible = await evalJs("document.getElementById('tab-pull').classList.contains('active')");
  console.log('  切到拉取页:', pullVisible ? 'OK' : 'FAIL');

  // 触发预检（用临时目录构造一个含敏感文件与大文件的样例）
  const sampleDir = path.join(require('os').tmpdir(), 'cbt-inspect-' + Date.now());
  fs.mkdirSync(path.join(sampleDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(sampleDir, 'package.json'), '{}');
  fs.writeFileSync(path.join(sampleDir, '.env'), 'K=v');
  fs.writeFileSync(path.join(sampleDir, 'node_modules', 'x.js'), 'x');

  const preflightResult = await evalJs(`(async () => {
    const dir = ${JSON.stringify(sampleDir)};
    const r = await window.api.preflight(dir);
    return { ok: r.ok, template: r.template && r.template.label, sensitive: (r.sensitive||[]).length, large: (r.large||[]).length };
  })()`);
  console.log('  预检调用:', JSON.stringify(preflightResult));
  fs.rmSync(sampleDir, { recursive: true, force: true });

  // 切回备份页
  await evalJs("document.querySelector('[data-tab=\"backup\"]').click()");

  // 截图
  console.log('\n=== 截图 ===');
  const shot = await ws.send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(__dirname, '..', '.shots', 'backup-tab.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('  备份页已保存:', out);

  await evalJs("document.querySelector('[data-tab=\"pull\"]').click()");
  await new Promise((r) => setTimeout(r, 400));
  const shot2 = await ws.send('Page.captureScreenshot', { format: 'png' });
  const out2 = path.join(__dirname, '..', '.shots', 'pull-tab.png');
  fs.writeFileSync(out2, Buffer.from(shot2.data, 'base64'));
  console.log('  拉取页已保存:', out2);

  console.log('\n完成');
  process.exit(0);
})().catch((e) => {
  console.error('ERROR:', e.message);
  process.exit(1);
});
