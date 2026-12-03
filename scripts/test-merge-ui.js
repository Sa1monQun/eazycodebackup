'use strict';

/**
 * 合并模式 UI 端到端测试。
 * 验证：模式切换、二次确认弹窗、覆盖/保留清单、确认后实际合并、冲突检测。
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(method + ' 超时')); } }, 120000);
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
  const testRoot = path.join(os.tmpdir(), 'cbt-merge-' + Date.now());
  const targetDir = path.join(testRoot, 'workdir');
  fs.mkdirSync(targetDir, { recursive: true });
  // 本地内容：与远程 .gitignore 同名（会被覆盖）+ 本地独有文件（会保留）
  fs.writeFileSync(path.join(targetDir, '.gitignore'), '# LOCAL OLD CONTENT\n');
  fs.writeFileSync(path.join(targetDir, 'my-local-notes.txt'), '这是本地独有的文件，应保留');
  fs.writeFileSync(path.join(targetDir, 'work-in-progress.js'), 'console.log("本地未提交的工作");\n');

  // 初始化为 git 仓库并制造未提交改动 —— 模拟「远程也在改代码」的真实场景
  const git = require('../src/main/git');
  await git.git(['init', '-b', 'main'], targetDir);
  await git.git(['-c', 'user.name=T', '-c', 'user.email=t@t.com', 'add', '-A'], targetDir);
  await git.git(['-c', 'user.name=T', '-c', 'user.email=t@t.com', 'commit', '-m', 'init'], targetDir);
  fs.writeFileSync(path.join(targetDir, 'work-in-progress.js'), 'console.log("改了但没提交");\n');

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

  try {
    section('严格模式（默认）：非空目录应被拒绝');
    await js(`document.querySelector('[data-tab="pull"]').click();`);
    await js(`document.getElementById('p-repo-url').value = 'Sa1monQun/code-backup';`);
    await js(`document.getElementById('p-dir').value = ${JSON.stringify(targetDir)};`);
    await js(`document.getElementById('p-run').click();`);
    await new Promise((r) => setTimeout(r, 2500));

    const errShown = await js(`!document.getElementById('error-modal').classList.contains('hidden')`);
    check('非空目录弹出错误提示', errShown === true);
    const errTitle = await js(`document.getElementById('err-title').textContent`);
    check('错误标题为「目标目录不可用」', errTitle === '目标目录不可用', errTitle);
    const cfHidden = await js(`document.getElementById('confirm-modal').classList.contains('hidden')`);
    check('严格模式不弹确认框', cfHidden === true);
    await shot('merge-strict-reject.png');
    await js(`document.getElementById('err-close').click();`);

    section('切换到合并模式');
    await js(`document.querySelector('input[name="p-merge"][value="allow"]').click();`);
    const hint = await js(`document.getElementById('p-merge-hint').textContent`);
    check('提示文案已更新', hint.includes('合并模式'), hint);
    check('合并模式已选中',
      await js(`document.querySelector('input[name="p-merge"]:checked').value === 'allow'`));

    section('合并模式：二次确认弹窗');
    await js(`document.getElementById('p-run').click();`);
    await new Promise((r) => setTimeout(r, 3000));

    const cfVisible = await js(`!document.getElementById('confirm-modal').classList.contains('hidden')`);
    check('弹出二次确认框', cfVisible === true);

    const cfTitle = await js(`document.querySelector('#confirm-modal .modal-title').textContent`);
    check('确认框标题为中文', cfTitle === '确认合并到非空目录', cfTitle);

    const summary = await js(`document.getElementById('cf-summary').textContent`);
    console.log('    摘要: ' + summary.replace(/\s+/g, ' ').slice(0, 120));
    check('摘要含目标目录', summary.includes(targetDir) || summary.includes('目标目录'), summary.slice(0, 60));

    const owCount = await js(`document.getElementById('cf-overwrite-count').textContent`);
    const keepCount = await js(`document.getElementById('cf-keep-count').textContent`);
    console.log('    覆盖数: ' + owCount + ' | 保留数: ' + keepCount);
    check('覆盖数正确（1 个 .gitignore）', owCount === '1', owCount);
    check('保留数正确（2 个本地独有文件）', keepCount === '2', keepCount);

    const owText = await js(`document.getElementById('cf-overwrite').textContent`);
    check('覆盖清单含 .gitignore', owText.includes('.gitignore'), owText.slice(0, 60));

    const warnText = await js(`document.getElementById('cf-warn').classList.contains('hidden') ? '' : document.getElementById('cf-warn').textContent`);
    console.log('    警告区: ' + warnText.replace(/\s+/g, ' ').slice(0, 200));
    check('警告区提示未提交改动会丢失', warnText.includes('未提交的改动'), warnText.slice(0, 60));
    check('警告区说明 .git 不会被覆盖', warnText.includes('.git'), warnText.slice(0, 60));

    await shot('merge-confirm.png');

    section('取消确认：不应执行拉取');
    await js(`document.getElementById('cf-cancel').click();`);
    await new Promise((r) => setTimeout(r, 1200));
    const stillThere = fs.readFileSync(path.join(targetDir, '.gitignore'), 'utf8');
    check('取消后文件未被覆盖', stillThere.includes('LOCAL OLD CONTENT'), stillThere.slice(0, 40));
    const cfHidden2 = await js(`document.getElementById('confirm-modal').classList.contains('hidden')`);
    check('确认框已关闭', cfHidden2 === true);

    section('确认合并：实际执行');
    await js(`document.getElementById('p-run').click();`);
    await new Promise((r) => setTimeout(r, 3000));
    const cfVisible2 = await js(`!document.getElementById('confirm-modal').classList.contains('hidden')`);
    check('再次弹出确认框', cfVisible2 === true);
    await js(`document.getElementById('cf-confirm').click();`);

    let done = false;
    for (let i = 0; i < 60; i++) {
      const lt = await js(`document.getElementById('log-body').textContent`);
      const mh = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
      if (lt.includes('拉取完成') || !mh) { done = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    check('合并拉取完成', done === true);
    const modalHidden = await js(`document.getElementById('error-modal').classList.contains('hidden')`);
    check('合并过程无错误', modalHidden === true);

    const logText = await js(`document.getElementById('log-body').textContent`);
    console.log('    日志: ' + logText.replace(/\n/g, ' | ').slice(0, 260));
    check('日志说明覆盖数量', logText.includes('将覆盖') || logText.includes('覆盖'), logText.slice(0, 80));

    section('验证合并结果');
    const owAfter = fs.readFileSync(path.join(targetDir, '.gitignore'), 'utf8');
    check('.gitignore 已被远程版本覆盖', !owAfter.includes('LOCAL OLD CONTENT'), owAfter.slice(0, 40));
    check('本地独有文件保留', fs.existsSync(path.join(targetDir, 'my-local-notes.txt')));
    check('未提交的工作文件保留', fs.existsSync(path.join(targetDir, 'work-in-progress.js')));

    section('验证 .git 未被破坏（远程改代码场景的核心）');
    check('.git 目录仍存在', fs.existsSync(path.join(targetDir, '.git')));
    const statusRes = await git.git(['status', '--porcelain'], targetDir);
    const statusLines = statusRes.stdout.split('\n').filter((l) => l.trim());
    check('git status 可正常工作', !statusRes.failed, statusRes.stderr.slice(0, 80));
    check('git status 能看到改动', statusLines.length > 0, String(statusLines.length));
    console.log('    git status: ' + statusLines.join(' | ').slice(0, 160));
    const headRes = await git.git(['log', '--oneline', '-1'], targetDir);
    check('git 历史完整保留', !headRes.failed && headRes.stdout.includes('init'), headRes.stdout.slice(0, 60));

    await shot('merge-done.png');

    fs.rmSync(testRoot, { recursive: true, force: true });

  } catch (e) {
    fail++;
    console.log('\n异常: ' + e.message);
    console.log(e.stack);
    try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n${'='.repeat(40)}`);
  console.log(`合并功能测试: ${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(40));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
