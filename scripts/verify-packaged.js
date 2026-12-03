'use strict';

/**
 * 在打包后的 exe 上验证完整 UI 流程。
 * 与 ui-e2e.js 相同，但连接 9333 端口（打包版）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(method + ' 超时')); } }, 180000);
    });
  }
}

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`); }
}
function section(t) { console.log(`\n=== ${t} ===`); }

(async () => {
  const testRoot = path.join(os.tmpdir(), 'cbt-pkg-' + Date.now());
  const srcDir = path.join(testRoot, 'pkg-project');
  fs.mkdirSync(path.join(srcDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"pkgdemo"}');
  fs.writeFileSync(path.join(srcDir, 'README.md'), '# packaged demo');
  fs.writeFileSync(path.join(srcDir, 'src', 'app.js'), 'console.log("pkg");');
  fs.writeFileSync(path.join(srcDir, '.env'), 'KEY=must_not_leak');

  const targets = await getJson('http://127.0.0.1:9333/json/list');
  const page = targets.find((t) => t.type === 'page');
  if (!page) { console.log('FAIL 未找到打包版窗口'); process.exit(1); }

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
  };

  try {
    section('打包版环境检查');
    const env = await js(`window.api.checkEnv()`);
    check('IPC 正常', env.ok === true, JSON.stringify(env));
    check('已登录', env.authOk === true, env.error || '');
    check('git 就绪', env.gitAvailable === true);
    console.log('        账号: ' + env.login);

    section('打包版仓库列表');
    const repos = await js(`window.api.listRepos()`);
    check('仓库列表可读', repos.ok === true, repos.error || '');
    check('列表非空', repos.repos.length > 0, String(repos.repos.length));

    section('打包版执行备份');
    await js(`document.getElementById('b-dir').value = ${JSON.stringify(srcDir)};`);
    const repoName = 'cbt-pkg-' + Date.now().toString(36);
    await js(`document.querySelector('input[name="b-mode"][value="new"]').click();`);
    await js(`document.getElementById('b-new-name').value = ${JSON.stringify(repoName)};`);
    await js(`document.getElementById('b-run').click();`);

    let done = false;
    for (let i = 0; i < 90; i++) {
      const lt = await js(`document.getElementById('log-body').textContent`);
      const mh = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
      if (lt.includes('备份完成') || !mh) { done = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    check('备份有终态', done === true);
    const modalHidden = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
    check('备份无错误', modalHidden === true);
    const logText = await js(`document.getElementById('log-body').textContent`);
    check('日志含推送成功', logText.includes('推送成功'), logText.slice(0, 120));
    check('日志含快照', logText.includes('快照'), logText.slice(0, 120));
    await shot('packaged-backup.png');

    section('打包版执行拉取');
    await js(`document.querySelector('[data-tab="pull"]').click();`);
    const cloneTarget = path.join(testRoot, 'pkg-clone');
    fs.mkdirSync(cloneTarget, { recursive: true });
    await js(`document.getElementById('p-repo-url').value = 'Sa1monQun/${repoName}';`);
    await js(`document.getElementById('p-dir').value = ${JSON.stringify(cloneTarget)};`);
    await js(`document.getElementById('p-run').click();`);

    let pullDone = false;
    for (let i = 0; i < 90; i++) {
      const lt = await js(`document.getElementById('log-body').textContent`);
      const mh = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
      if (lt.includes('拉取完成') || !mh) { pullDone = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    check('拉取有终态', pullDone === true);
    const pullModalHidden = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
    check('拉取无错误', pullModalHidden === true);
    check('拉取出 README.md', fs.existsSync(path.join(cloneTarget, 'README.md')));
    check('拉取出 src/app.js', fs.existsSync(path.join(cloneTarget, 'src', 'app.js')));
    check('拉取不含 .env', !fs.existsSync(path.join(cloneTarget, '.env')));
    await shot('packaged-pull.png');

    section('打包版错误提示');
    await js(`document.querySelector('[data-tab="backup"]').click();`);
    await js(`document.getElementById('b-dir').value = '';`);
    await js(`document.getElementById('b-run').click();`);
    await new Promise((r) => setTimeout(r, 600));
    const modalShown = await js(`!document.getElementById('error-modal').classList.contains('hidden')`);
    check('错误弹窗正常', modalShown === true);

    section('清理');
    console.log(`  提示  测试仓库 Sa1monQun/${repoName} 需手动删除`);
    fs.rmSync(testRoot, { recursive: true, force: true });
    check('本地目录已清理', true);

  } catch (e) {
    fail++;
    console.log('\n异常: ' + e.message);
    console.log(e.stack);
  }

  console.log(`\n${'='.repeat(40)}`);
  console.log(`打包版验证: ${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(40));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
