'use strict';

/**
 * Git Data API 传输层。
 *
 * 背景：目标机器的网络代理只放行 api.github.com，封锁了 github.com，
 * 而 github.com 是 git over HTTPS 的必经主机。因此推送/拉取完全通过
 * REST API 实现，不依赖 git 协议。
 *
 * 推送链路：blob -> tree -> commit -> PATCH ref
 * 拉取链路：tarball 下载 + 本地解包
 */

const zlib = require('zlib');
const https = require('https');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/**
 * 调用 GitHub API。
 */
async function api(token, method, apiPath, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': API_VERSION,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'code-backup-tool'
  };
  if (body) headers['Content-Type'] = 'application/json';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch(`${API_BASE}${apiPath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data, raw: text };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      data: null,
      raw: e.name === 'AbortError' ? '请求超时（60s）' : `网络请求失败：${e.message}`
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 列出仓库所有文件（含子目录），用于构造完整 tree。
 * @returns {Promise<Array<{path:string, sha:string, mode:string, type:string}>>}
 */
async function listRemoteTree(token, owner, repo, branch) {
  const r = await api(token, 'GET', `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  if (!r.ok) {
    const e = new Error(r.data && r.data.message ? r.data.message : r.raw);
    e.status = r.status;
    throw e;
  }
  if (!r.data.truncated) {
    return r.data.tree
      .filter((n) => n.type === 'blob')
      .map((n) => ({ path: n.path, sha: n.sha, mode: n.mode, type: 'blob' }));
  }
  // 树被截断（超大仓库），需要逐目录拉取
  return fetchTreeRecursive(token, owner, repo, branch, '');
}

async function fetchTreeRecursive(token, owner, repo, branch, prefix) {
  const out = [];
  const r = await api(token, 'GET',
    `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  if (!r.ok) return out;
  for (const node of r.data.tree || []) {
    if (node.type !== 'blob') continue;
    out.push({ path: node.path, sha: node.sha, mode: node.mode, type: 'blob' });
  }
  return out;
}

/**
 * 为单个文件创建 blob。
 * @param {string} token
 * @param {Buffer|string} content
 */
async function createBlob(token, owner, repo, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const r = await api(token, 'POST', `/repos/${owner}/${repo}/git/blobs`, {
    content: buf.toString('base64'),
    encoding: 'base64'
  });
  if (!r.ok) {
    throw new Error(r.data && r.data.message ? r.data.message : r.raw);
  }
  return r.data.sha;
}

/**
 * 创建 tree。
 * @param {Array} treeEntries
 * @param {string|null} baseTree 上一个 tree 的 sha（增量推送时传入）
 */
async function createTree(token, owner, repo, treeEntries, baseTree = null) {
  const body = { tree: treeEntries };
  if (baseTree) body.base_tree = baseTree;
  const r = await api(token, 'POST', `/repos/${owner}/${repo}/git/trees`, body);
  if (!r.ok) {
    throw new Error(r.data && r.data.message ? r.data.message : r.raw);
  }
  return r.data.sha;
}

/**
 * 创建 commit。
 * @param {string} message
 * @param {string} treeSha
 * @param {string[]} parents 父提交 sha 数组，增量推送时带上远程当前 head
 */
async function createCommit(token, owner, repo, message, treeSha, parents) {
  const r = await api(token, 'POST', `/repos/${owner}/${repo}/git/commits`, {
    message,
    tree: treeSha,
    parents: parents || []
  });
  if (!r.ok) {
    const e = new Error(r.data && r.data.message ? r.data.message : r.raw);
    e.status = r.status;
    throw e;
  }
  return r.data.sha;
}

/**
 * 读取分支当前 head commit sha。
 * @returns {Promise<string|null>}
 */
async function getRefHead(token, owner, repo, branch) {
  const r = await api(token, 'GET',
    `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  if (!r.ok) return null;
  return r.data.object.sha;
}

/**
 * 读取分支当前 tree sha（用于增量构造 tree）。
 */
async function getBranchTree(token, owner, repo, branch) {
  const r = await api(token, 'GET',
    `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}`);
  if (!r.ok) return null;
  return r.data.sha;
}

/**
 * 更新 ref。force=false 时若非 fast-forward 会失败。
 */
async function updateRef(token, owner, repo, branch, sha, force = false) {
  const r = await api(token, 'PATCH', `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    sha,
    force
  });
  if (!r.ok) {
    const e = new Error(r.data && r.data.message ? r.data.message : r.raw);
    e.status = r.status;
    throw e;
  }
  return r.data.object.sha;
}

/**
 * 创建 ref（分支或 tag）。
 */
async function createRef(token, owner, repo, ref, sha) {
  const r = await api(token, 'POST', `/repos/${owner}/${repo}/git/refs`, { ref, sha });
  if (!r.ok) {
    const e = new Error(r.data && r.data.message ? r.data.message : r.raw);
    e.status = r.status;
    throw e;
  }
  return r.data.object.sha;
}

/**
 * 删除 ref（快照清理用）。
 */
async function deleteRef(token, owner, repo, ref) {
  const r = await api(token, 'DELETE', `/repos/${owner}/${repo}/git/refs/${ref}`);
  return r.ok || r.status === 422;
}

/**
 * 列出 tag。
 */
async function listTags(token, owner, repo) {
  const r = await api(token, 'GET', `/repos/${owner}/${repo}/tags?per_page=100`);
  if (!r.ok) return [];
  return r.data.map((t) => t.name);
}

/**
 * 下载 tarball 并解包到目标目录。
 * 走 api.github.com 的 tarball 端点，绕开被封锁的 codeload。
 */
function downloadTarball(token, owner, repo, ref, targetDir) {
  return new Promise((resolve, reject) => {
    const url = `${API_BASE}/repos/${owner}/${repo}/tarball/${encodeURIComponent(ref)}`;
    const req = https.get(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': API_VERSION,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'code-backup-tool'
      }
    }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        res.resume();
        // 跟随重定向，但保留 Authorization 头
        const loc = res.headers.location;
        https.get(loc, {
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': 'code-backup-tool'
          }
        }, (r2) => {
          if (r2.statusCode !== 200) {
            r2.resume();
            reject(new Error(`下载失败 HTTP ${r2.statusCode}`));
            return;
          }
          pipeToDir(r2, targetDir, resolve, reject);
        }).on('error', reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`下载失败 HTTP ${res.statusCode}`));
        return;
      }
      pipeToDir(res, targetDir, resolve, reject);
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('下载超时')));
  });
}

/**
 * 定位可用的 tar 可执行文件。
 *
 * 必须优先用 Windows 自带的 bsdtar（System32\tar.exe）：
 * Git Bash 自带的 MSYS tar 会把 Windows 绝对路径 C:\... 误解析成远程主机 C:，
 * 报 "Cannot connect to C: resolve failed"。
 */
function findTar() {
  const systemTar = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'tar.exe'
  );
  if (fs.existsSync(systemTar)) {
    return systemTar;
  }
  return 'tar';
}

/**
 * 把 tar.gz 流写入临时文件，再用 tar 解包。
 */
function pipeToDir(stream, targetDir, resolve, reject) {
  const tmp = path.join(
    require('os').tmpdir(),
    `cbt-tar-${crypto.randomBytes(6).toString('hex')}.tar.gz`
  );
  const out = fs.createWriteStream(tmp);
  let size = 0;
  const MAX = 2 * 1024 * 1024 * 1024; // 2GB 上限，防磁盘打满

  stream.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX) {
      stream.destroy();
      out.destroy();
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      reject(new Error('仓库体积超过 2GB，已中止下载'));
    }
  });

  stream.pipe(out);
  out.on('error', reject);
  out.on('finish', () => {
    // tarball 解出来是一层 owner-repo-sha/ 前缀目录，需要剥离
    const tarExe = findTar();
    const tar = spawn(tarExe, ['-xzf', tmp, '-C', targetDir, '--strip-components=1'], {
      windowsHide: true
    });
    let stderr = '';
    tar.stderr.on('data', (d) => { stderr += d.toString(); });
    tar.on('error', (e) => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      reject(new Error(`解包失败：${e.message}`));
    });
    tar.on('close', (code) => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      // bsdtar 在「本地目录非空且类型冲突」时只写 stderr，退出码仍为 0。
      // 因此必须同时检查 stderr，否则会把失败当成成功。
      const errText = stderr.trim();
      const hasError = errText.length > 0;
      if (code === 0 && !hasError) {
        resolve({ ok: true, bytes: size });
      } else {
        reject(new Error(
          `解包失败：${errText || ('tar 退出码 ' + code)}`
        ));
      }
    });
  });
}

/**
 * 用 API 拉取仓库到本地目录。
 */
async function pullViaApi(token, owner, repo, ref, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  await downloadTarball(token, owner, repo, ref, targetDir);
  return { ok: true };
}

/**
 * 递归收集本地目录下的文件与目录（相对路径，POSIX 分隔符）。
 * @returns {{files:Set<string>, dirs:Set<string>}}
 */
function listLocalTree(dir) {
  const files = new Set();
  const dirs = new Set();
  const skipDirs = new Set(['.git']);

  function walk(current, prefix, depth) {
    if (depth > 16) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        dirs.add(rel);
        walk(full, rel, depth + 1);
      } else if (entry.isFile()) {
        files.add(rel);
      }
    }
  }

  walk(dir, '', 0);
  return { files, dirs };
}

/**
 * 检查本地目录的 git 工作区状态。
 * 用于合并前警告：未提交的改动在覆盖后会丢失。
 */
function inspectLocalWorktree(dir) {
  const result = { isRepo: false, dirty: false, changedCount: 0, branch: null };
  if (!fs.existsSync(path.join(dir, '.git'))) return result;
  result.isRepo = true;
  try {
    const { execFileSync } = require('child_process');
    const opts = {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'ignore']
    };
    const status = execFileSync('git', ['status', '--porcelain'], opts);
    const lines = String(status).split('\n').filter((l) => l.trim());
    result.dirty = lines.length > 0;
    result.changedCount = lines.length;
    try {
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts);
      result.branch = String(branch).trim();
    } catch {
      result.branch = null;
    }
  } catch {
    // git 不可用或目录异常，按未知处理
  }
  return result;
}

/**
 * 预检合并影响：比对远程文件树与本地目录。
 *
 * 合并语义（tar 默认行为，已实测）：
 *   - 同名文件 → 被远程版本覆盖
 *   - 本地独有文件 → 保留
 *   - 类型冲突（本地文件 vs 远程目录，或反之）→ tar 会报错或静默替换，需特别提示
 *
 * 重要：GitHub 的 tarball 不含 .git 目录，因此覆盖只影响工作树文件，
 * 本地 git 历史完整保留，git status 可正常显示改动。
 *
 * @returns {Promise<{
 *   willOverwrite: string[],
 *   willKeep: string[],
 *   conflicts: Array<{path:string, localType:string, remoteType:string}>,
 *   localFileCount: number,
 *   remoteFileCount: number,
 *   worktree: object
 * }>}
 */
async function previewMerge(token, owner, repo, ref, targetDir) {
  const remoteTree = await listRemoteTree(token, owner, repo, ref);
  const remoteFiles = remoteTree.map((n) => n.path);
  const remoteDirs = new Set();
  for (const p of remoteFiles) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      remoteDirs.add(parts.slice(0, i).join('/'));
    }
  }

  const local = listLocalTree(targetDir);
  const worktree = inspectLocalWorktree(targetDir);

  const willOverwrite = [];
  const conflicts = [];

  for (const p of remoteFiles) {
    const isLocalFile = local.files.has(p);
    const isLocalDir = local.dirs.has(p);
    if (isLocalFile) {
      willOverwrite.push(p);
      continue;
    }
    // 本地同名是目录，但远程是文件 → tar 无法直接覆盖（会报错）
    if (isLocalDir) {
      conflicts.push({ path: p, localType: '目录', remoteType: '文件' });
    }
  }

  // 本地是文件，但远程同名位置是目录 → tar 会删掉文件替换成目录
  for (const p of local.files) {
    if (remoteDirs.has(p)) {
      conflicts.push({ path: p, localType: '文件', remoteType: '目录' });
    }
  }

  const remoteFileSet = new Set(remoteFiles);
  const willKeep = [...local.files].filter((p) => !remoteFileSet.has(p)).sort();

  return {
    willOverwrite: willOverwrite.sort(),
    willKeep,
    conflicts,
    localFileCount: local.files.size,
    remoteFileCount: remoteFiles.length,
    worktree
  };
}

module.exports = {
  api,
  listRemoteTree,
  createBlob,
  createTree,
  createCommit,
  getRefHead,
  getBranchTree,
  updateRef,
  createRef,
  deleteRef,
  listTags,
  downloadTarball,
  pullViaApi,
  previewMerge,
  listLocalTree,
  inspectLocalWorktree
};
