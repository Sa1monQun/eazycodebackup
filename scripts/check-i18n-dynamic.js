'use strict';

/**
 * 动态界面文案中文化检查。
 * 覆盖初始界面之外的动态内容：预检面板、日志面板、错误弹窗。
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(method + ' 超时')); } }, 60000);
    });
  }
}

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`); }
}
function section(t) { console.log(`\n=== ${t} ===`); }

/** 允许的技术专有名词（不算未汉化） */
const ALLOWED = /\b(GitHub|Git|SSH|HTTP|HTTPS|API|OAuth|PAT|GCM|LFS|Node\.js|Python|Java|Go|Rust|PHP|C#|HTML|CSS|JSON|UTF-8|main|master|backup|src|dist|token|email|mp|pem|rsa|ed25519|id_rsa|env|npmrc|netrc|pgpass|secrets|credentials|service-account|json|github\.com|api\.github\.com|localhost|Sa1monQun)\b/i;

(async () => {
  const testRoot = path.join(os.tmpdir(), 'cbt-i18n-' + Date.now());
  const srcDir = path.join(testRoot, 'i18n-demo');
  fs.mkdirSync(path.join(srcDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"i18ndemo"}');
  fs.writeFileSync(path.join(srcDir, 'README.md'), '# demo');
  fs.writeFileSync(path.join(srcDir, 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(srcDir, '.env'), 'K=v');
  fs.writeFileSync(path.join(srcDir, 'id_rsa'), 'k');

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

  const shot = async (name) => {
    const s = await ws.send('Page.captureScreenshot', { format: 'png' });
    const out = path.join(__dirname, '..', '.shots', name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(s.data, 'base64'));
    return out;
  };

  /** 提取纯英文文本行（排除技术名词） */
  const findEnglish = (selector) => js(`(function(){
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return [];
    var t = (el.innerText || el.textContent || '').split('\\n').map(function(s){return s.trim();}).filter(Boolean);
    return t;
  })()`);

  try {
    section('预检面板文案');
    await js(`(async () => {
      document.getElementById('b-dir').value = ${JSON.stringify(srcDir)};
      return true;
    })()`);
    // 走真实预检渲染路径
    await js(`(async () => {
      const r = await window.api.preflight(${JSON.stringify(srcDir)});
      // 复用 renderer 内部的渲染逻辑：直接调用 runPreflight 的等价流程
      document.getElementById('b-dir').value = ${JSON.stringify(srcDir)};
      return true;
    })()`);
    // 触发真实的预检（模拟点击选择按钮的路径）
    await js(`(function(){
      // renderer 暴露的 runPreflight 未挂到 window，改用事件流：
      // 直接给 b-dir 赋值并派发 input，然后手动调用内部逻辑
      var ev = new Event('input', {bubbles:true});
      document.getElementById('b-dir').dispatchEvent(ev);
      return true;
    })()`);
    // 最可靠：调用 picker 不可自动化，改为直接验证 API 返回的文案
    const apiText = await js(`(async () => {
      const r = await window.api.preflight(${JSON.stringify(srcDir)});
      return JSON.stringify({ template: r.template.label, sensitive: r.sensitive.map(s=>s.label), gitignore: r.gitignoreExists });
    })()`);
    console.log('    预检返回:', apiText);
    const apiObj = JSON.parse(apiText);
    check('模板标签为中文', /[一-龥]/.test(apiObj.template) || /Node\.js|Python|Java|Go|Rust|PHP|C#/.test(apiObj.template), apiObj.template);
    const sensEnglish = apiObj.sensitive.filter((s) => /^[A-Za-z]/.test(s) && !ALLOWED.test(s));
    check('敏感文件标签为中文', sensEnglish.length === 0, sensEnglish.join(' | '));
    apiObj.sensitive.forEach((s) => console.log('    ' + s));

    section('错误弹窗文案');
    await js(`document.getElementById('b-dir').value = '';`);
    await js(`document.getElementById('b-run').click();`);
    await new Promise((r) => setTimeout(r, 700));
    const errTitle = await js(`document.getElementById('err-title').textContent`);
    const errHint = await js(`document.getElementById('err-hint').textContent`);
    check('错误标题为中文', /[一-龥]/.test(errTitle), errTitle);
    check('错误建议为中文', /[一-龥]/.test(errHint), errHint);
    console.log('    标题: ' + errTitle);
    console.log('    建议: ' + errHint);
    await shot('i18n-error.png');
    await js(`document.getElementById('err-close').click();`);

    section('日志面板文案');
    // 触发一个必然失败的操作（拉取到非空目录），产生真实日志
    const busy = path.join(testRoot, 'busy');
    fs.mkdirSync(busy, { recursive: true });
    fs.writeFileSync(path.join(busy, 'x.txt'), 'x');
    await js(`document.querySelector('[data-tab="pull"]').click();`);
    await js(`document.getElementById('p-repo-url').value = 'Sa1monQun/h5-css-js';`);
    await js(`document.getElementById('p-dir').value = ${JSON.stringify(busy)};`);
    await js(`document.getElementById('p-run').click();`);
    await new Promise((r) => setTimeout(r, 2500));

    const logText = await js(`document.getElementById('log-body').innerText`);
    const logLines = logText.split('\n').map((s) => s.trim()).filter(Boolean);
    console.log('    日志内容:');
    logLines.forEach((l) => console.log('      ' + l));
    const logEnglish = logLines.filter((l) => /^[A-Za-z]/.test(l) && !ALLOWED.test(l));
    check('日志无未汉化英文行', logEnglish.length === 0, logEnglish.join(' | '));

    const logTitle = await js(`document.getElementById('log-title').textContent`);
    check('日志标题为中文', /[一-龥]/.test(logTitle), logTitle);
    await shot('i18n-log.png');

    section('菜单栏截图');
    await shot('i18n-final.png');

    fs.rmSync(testRoot, { recursive: true, force: true });

  } catch (e) {
    fail++;
    console.log('\n异常: ' + e.message);
    console.log(e.stack);
  }

  console.log(`\n${'='.repeat(40)}`);
  console.log(`动态文案检查: ${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(40));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
