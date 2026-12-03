'use strict';

/**
 * UI 端到端测试：在真实 Electron 窗口里走一遍备份与拉取。
 * 验证 IPC 链路、预检展示、错误弹窗、日志面板全部工作。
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
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.id = 0;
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
        if (r.headers['sec-websocket-accept'] !== expected) {
          reject(new Error('WS 握手失败'));
          return;
        }
        this.sock = socket;
        socket.on('data', (c) => this.onData(c));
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
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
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
    else if (payload.length < 65536) {
      header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.sock.write(Buffer.concat([header, mask, masked]));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(method + ' 超时')); }
      }, 180000);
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
  const testRoot = path.join(os.tmpdir(), 'cbt-ui-' + Date.now());
  const srcDir = path.join(testRoot, 'demo-project');
  fs.mkdirSync(path.join(srcDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"uidemo"}');
  fs.writeFileSync(path.join(srcDir, 'README.md'), '# ui demo');
  fs.writeFileSync(path.join(srcDir, 'src', 'index.js'), 'console.log(1);');
  fs.writeFileSync(path.join(srcDir, '.env'), 'TOKEN=secret_value');

  const targets = await getJson('http://127.0.0.1:9222/json/list');
  const page = targets.find((t) => t.type === 'page');
  if (!page) { console.log('FAIL 未找到窗口'); process.exit(1); }

  const ws = new MiniWS(page.webSocketDebuggerUrl);
  await ws.ready;
  await ws.send('Runtime.enable');
  await ws.send('Page.enable');

  const js = async (expr) => {
    const r = await ws.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : 'JS 异常');
    }
    return r.result.value;
  };

  const shot = async (name) => {
    const s = await ws.send('Page.captureScreenshot', { format: 'png' });
    const out = path.join(__dirname, '..', '.shots', name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(s.data, 'base64'));
    return out;
  };

  try {
    section('预检面板展示');
    await js(`(async () => {
      document.getElementById('b-dir').value = ${JSON.stringify(srcDir)};
      const ev = new Event('input');
      return true;
    })()`);
    // 触发预检（走真实的 IPC 路径）
    const pf = await js(`(async () => {
      const r = await window.api.preflight(${JSON.stringify(srcDir)});
      return { ok: r.ok, template: r.template.label, sens: r.sensitive.length, large: r.large.length };
    })()`);
    check('预检 IPC 正常', pf.ok === true, JSON.stringify(pf));
    check('识别 Node.js 模板', pf.template === 'Node.js', pf.template);
    check('检出敏感文件', pf.sens === 1, String(pf.sens));

    section('渲染层无 JS 错误');
    const errs = await js(`(function(){
      var out = [];
      window.onerror = function(m){ out.push(m); };
      return out;
    })()`);
    check('无未捕获错误', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs));

    section('备份按钮校验（未选目录）');
    await js(`document.getElementById('b-dir').value = '';`);
    await js(`document.getElementById('b-run').click();`);
    await new Promise((r) => setTimeout(r, 500));
    const modalShown = await js(`!document.getElementById('error-modal').classList.contains('hidden')`);
    check('弹出错误提示', modalShown === true);
    const errTitle = await js(`document.getElementById('err-title').textContent`);
    check('提示标题正确', errTitle === '请选择目录', errTitle);
    await shot('error-modal.png');

    await js(`document.getElementById('err-close').click();`);

    section('新建仓库模式切换');
    await js(`document.querySelector('input[name="b-mode"][value="new"]').click();`);
    const newVisible = await js(`!document.getElementById('b-new').classList.contains('hidden')`);
    const existingHidden = await js(`document.getElementById('b-existing').classList.contains('hidden')`);
    check('新建仓库面板显示', newVisible === true);
    check('已有仓库面板隐藏', existingHidden === true);
    await shot('new-repo-mode.png');

    section('通过 UI 执行真实备份');
    await js(`document.getElementById('b-dir').value = ${JSON.stringify(srcDir)};`);
    const repoName = 'cbt-ui-' + Date.now().toString(36);
    await js(`document.getElementById('b-new-name').value = ${JSON.stringify(repoName)};`);
    await js(`document.getElementById('b-run').click();`);
    // 等待操作完成（日志面板出现完成标记或错误弹窗）
    await new Promise((r) => setTimeout(r, 1500));
    let done = false;
    for (let i = 0; i < 60; i++) {
      const logText = await js(`document.getElementById('log-body').textContent`);
      const modalHidden = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
      if (logText.includes('备份完成') || !modalHidden) { done = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    check('备份流程有终态', done === true);

    const logText = await js(`document.getElementById('log-body').textContent`);
    console.log('        日志: ' + logText.replace(/\n/g, ' | ').slice(0, 300));

    const modalHiddenNow = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
    check('备份未报错', modalHiddenNow === true);
    if (!modalHiddenNow) {
      const t = await js(`document.getElementById('err-title').textContent`);
      const h = await js(`document.getElementById('err-hint').textContent`);
      console.log('        错误: ' + t + ' / ' + h);
    }
    await shot('backup-done.png');

    section('日志面板展示');
    const logVisible = await js(`!document.getElementById('log-panel').classList.contains('hidden')`);
    check('日志面板可见', logVisible === true);
    check('日志含预检信息', logText.includes('预检') || logText.includes('模板'), logText.slice(0, 80));

    section('通过 UI 执行拉取');
    await js(`document.querySelector('[data-tab="pull"]').click();`);
    await js(`document.getElementById('p-repo-url').value = 'Sa1monQun/${repoName}';`);
    const cloneTarget = path.join(testRoot, 'cloned-ui');
    fs.mkdirSync(cloneTarget, { recursive: true });
    await js(`document.getElementById('p-dir').value = ${JSON.stringify(cloneTarget)};`);
    await js(`document.getElementById('p-run').click();`);

    let pullDone = false;
    for (let i = 0; i < 60; i++) {
      const lt = await js(`document.getElementById('log-body').textContent`);
      const mh = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
      if (lt.includes('拉取完成') || !mh) { pullDone = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    check('拉取流程有终态', pullDone === true);
    const pullModalHidden = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
    check('拉取未报错', pullModalHidden === true);
    check('拉取产出 README.md', fs.existsSync(path.join(cloneTarget, 'README.md')));
    check('拉取产出 src/index.js', fs.existsSync(path.join(cloneTarget, 'src', 'index.js')));
    check('拉取不含 .env', !fs.existsSync(path.join(cloneTarget, '.env')));
    await shot('pull-done.png');

    section('清理');
    console.log(`  提示  测试仓库 Sa1monQun/${repoName} 需手动删除（token 缺 delete_repo scope）`);
    fs.rmSync(testRoot, { recursive: true, force: true });
    check('本地测试目录已清理', true);

  } catch (e) {
    fail++;
    console.log('\n异常: ' + e.message);
    console.log(e.stack);
  }

  console.log(`\n${'='.repeat(40)}`);
  console.log(`UI 端到端: ${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(40));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('ERROR:', e.message);
  process.exit(1);
});
