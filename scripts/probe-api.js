'use strict';

/** Git Data API 端到端能力探测。用于确定网络受限下的推送/拉取实现路径。 */

const github = require('../src/main/github');

(async () => {
  const tRes = await github.getToken();
  if (!tRes.ok) {
    console.log('FAIL 取 token:', tRes.error);
    process.exit(1);
  }
  const token = tRes.token;
  const H = {
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
    Accept: 'application/vnd.github+json'
  };

  const call = async (method, p, body) => {
    const res = await fetch('https://api.github.com' + p, {
      method,
      headers: H,
      body: body ? JSON.stringify(body) : undefined
    });
    const txt = await res.text();
    let d = null;
    try { d = JSON.parse(txt); } catch { /* 非 JSON */ }
    return { status: res.status, ok: res.ok, data: d, raw: txt };
  };

  console.log('=== 1. 建仓（auto_init 让仓库非空，Git Data API 才允许操作） ===');
  const c = await call('POST', '/user/repos', {
    name: 'cbt-probe-' + Date.now().toString(36), private: true, auto_init: true
  });
  console.log('  status', c.status, c.ok ? c.data.full_name : c.raw.slice(0, 200));
  if (!c.ok) process.exit(1);
  const repo = c.data.full_name;

  console.log('=== 2. 建 blob ===');
  const b = await call('POST', `/repos/${repo}/git/blobs`, {
    content: Buffer.from('hello world').toString('base64'), encoding: 'base64'
  });
  console.log('  status', b.status, b.ok ? b.data.sha : b.raw.slice(0, 300));
  const blobSha = b.data && b.data.sha;

  console.log('=== 3. 建 tree ===');
  const tr = await call('POST', `/repos/${repo}/git/trees`, {
    tree: [{ path: 'hello.txt', mode: '100644', type: 'blob', sha: blobSha }]
  });
  console.log('  status', tr.status, tr.ok ? tr.data.sha : tr.raw.slice(0, 300));
  const treeSha = tr.data && tr.data.sha;

  console.log('=== 4. 建 commit ===');
  const cm = await call('POST', `/repos/${repo}/git/commits`, {
    message: 'api push test', tree: treeSha, parents: []
  });
  console.log('  status', cm.status, cm.ok ? cm.data.sha : cm.raw.slice(0, 300));
  const commitSha = cm.data && cm.data.sha;

  console.log('=== 5. 建 ref ===');
  const rf = await call('POST', `/repos/${repo}/git/refs`, {
    ref: 'refs/heads/main', sha: commitSha
  });
  console.log('  status', rf.status, rf.ok ? 'OK' : rf.raw.slice(0, 300));

  console.log('=== 6. 验证远程内容 ===');
  const tree = await call('GET', `/repos/${repo}/git/trees/main?recursive=1`);
  console.log('  status', tree.status, '路径:',
    tree.data && tree.data.tree ? tree.data.tree.map((x) => x.path).join(',') : tree.raw.slice(0, 200));

  console.log('=== 7. 读回文件内容 ===');
  const ct = await call('GET', `/repos/${repo}/contents/hello.txt`);
  console.log('  status', ct.status, '内容:',
    ct.data && ct.data.content ? Buffer.from(ct.data.content, 'base64').toString() : ct.raw.slice(0, 200));

  console.log('=== 8. 建 tag ===');
  const tg = await call('POST', `/repos/${repo}/git/refs`, {
    ref: 'refs/tags/backup-20261203-120000', sha: commitSha
  });
  console.log('  status', tg.status, tg.ok ? 'OK' : tg.raw.slice(0, 300));

  console.log('=== 9. 删 tag ===');
  const dt = await call('DELETE', `/repos/${repo}/git/refs/tags/backup-20261203-120000`);
  console.log('  status', dt.status, dt.ok ? 'OK' : dt.raw.slice(0, 300));

  console.log('=== 10. 更新已有 ref（增量推送） ===');
  const upd = await call('PATCH', `/repos/${repo}/git/refs/heads/main`, {
    sha: commitSha, force: false
  });
  console.log('  status', upd.status, upd.ok ? 'OK' : upd.raw.slice(0, 300));

  console.log('=== 11. 删仓库 ===');
  const del = await call('DELETE', `/repos/${repo}`);
  console.log('  status', del.status, del.ok ? 'OK' : del.raw.slice(0, 200));
})();
