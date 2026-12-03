'use strict';

/**
 * API 传输层的推送编排。
 *
 * 流程：读取远程 tree → 比对本地文件找出差异 → 只上传变化的 blob
 *      → 构造新 tree → 建 commit → 更新 ref
 *
 * 这样做的两个好处：
 *   1. 只传变化的文件，节省 API 配额与带宽
 *   2. 天然实现"增量"语义，不会每次推全量
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const transport = require('./transport-api');
const git = require('./git');
const gitignore = require('./gitignore');

/**
 * 计算本地文件的 git blob sha。
 * 等价于 `git hash-object`，但不依赖外部进程。
 */
function gitBlobSha(buf) {
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

/**
 * 递归收集本地需要纳入的文件。
 *
 * 遵守项目自己的 .gitignore —— 用户排除掉的东西不应该被备份上去。
 * 同时跳过常见的依赖/构建目录（即使 .gitignore 没写）。
 *
 * @param {string} dir 本地目录
 * @param {object} opts
 *   - exclude: 额外排除的路径（相对路径数组）
 *   - respectGitignore: 是否遵守 .gitignore（默认 true）
 * @returns {Array<{path:string, fullPath:string, size:number}>}
 */
function collectFiles(dir, opts = {}) {
  const skipDirs = new Set([
    '.git', 'node_modules', '.venv', 'venv', 'dist', 'build', 'out', 'target',
    '__pycache__', '.idea', '.vscode', '.next', '.nuxt', '.gradle', 'vendor',
    '.pytest_cache', '.workbuddy', '.tox', '.mypy_cache', '.ruff_cache', 'coverage'
  ]);
  const exclude = new Set((opts.exclude || []).map((p) => p.replace(/\\/g, '/')));
  const respectGitignore = opts.respectGitignore !== false;
  const { rules } = respectGitignore
    ? gitignore.loadIgnoreRules(dir)
    : { rules: [] };

  const files = [];

  function walk(current, depth) {
    if (depth > 16) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (exclude.has(rel)) continue;

      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        // 目录本身被忽略则整棵子树都跳过
        if (respectGitignore && gitignore.isIgnored(rel, true, rules)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      if (respectGitignore && gitignore.isIgnored(rel, false, rules)) continue;

      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        continue;
      }
      files.push({ path: rel, fullPath: full, size });
    }
  }

  walk(dir, 0);
  return files;
}

/**
 * 计算目录的 tree sha（用于与远程比对）。
 * 与 git 的 tree 格式一致：条目按名称排序，"dir/file" 作为名字，"40000" 作为模式。
 */
function computeTreeSha(entries) {
  const sorted = [...entries].sort((a, b) => {
    const an = a.path + (a.isDir ? '/' : '');
    const bn = b.path + (b.isDir ? '/' : '');
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
  let content = '';
  for (const e of sorted) {
    const name = e.path + (e.isDir ? '/' : '');
    const mode = e.isDir ? '40000' : e.mode;
    const type = e.isDir ? 'tree' : 'blob';
    content += `${mode} ${type} ${e.sha}\t${name}\n`;
  }
  const header = Buffer.from(`tree ${Buffer.byteLength(content)}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(content).digest('hex');
}

/**
 * 由扁平文件列表构造 tree 条目。
 *
 * GitHub 的 tree API 接受完整路径（如 src/lib/util.js），
 * 会自动构造嵌套目录树。实测本地计算嵌套 tree sha 不被 GitHub 接受，
 * 因此这里直接传完整路径，由 GitHub 负责嵌套。
 *
 * @param {Array<{path:string, sha:string, mode:string}>} flatEntries
 * @returns {Array} tree 条目数组
 */
function buildNestedTree(flatEntries) {
  return flatEntries.map((e) => ({
    path: e.path,
    mode: e.mode || '100644',
    type: 'blob',
    sha: e.sha
  }));
}

/**
 * 通过 Git Data API 推送本地目录到远程分支。
 *
 * @param {object} params
 *   - token
 *   - owner
 *   - repo
 *   - branch
 *   - dir: 本地目录
 *   - message: commit message
 *   - exclude: 额外排除的相对路径
 * @returns {Promise<{ok:boolean, commitSha?:string, changed?:number, skipped?:number, error?:string}>}
 */
async function pushDirectory(params) {
  const { token, owner, repo, branch, dir, message, exclude = [] } = params;

  try {
    // 1. 本地文件 -> blob sha
    const localFiles = collectFiles(dir, { exclude });
    const localMap = new Map();
    for (const f of localFiles) {
      let buf;
      try {
        buf = fs.readFileSync(f.fullPath);
      } catch {
        continue;
      }
      localMap.set(f.path, { sha: gitBlobSha(buf), mode: '100644', buf });
    }

    // 2. 远程现有 tree
    let remoteTree = [];
    let remoteHead = null;
    let remoteTreeSha = null;
    try {
      remoteHead = await transport.getRefHead(token, owner, repo, branch);
      remoteTreeSha = await transport.getBranchTree(token, owner, repo, branch);
      if (remoteTreeSha) {
        remoteTree = await transport.listRemoteTree(token, owner, repo, branch);
      }
    } catch {
      remoteTree = [];
    }

    const remoteMap = new Map(remoteTree.map((n) => [n.path, n.sha]));

    // 3. 找出差异
    const changedPaths = [];
    for (const [p, info] of localMap) {
      if (remoteMap.get(p) !== info.sha) {
        changedPaths.push(p);
      }
    }
    const removedPaths = [...remoteMap.keys()].filter((p) => !localMap.has(p));

    if (changedPaths.length === 0 && removedPaths.length === 0) {
      return { ok: true, unchanged: true, commitSha: remoteHead, changed: 0, skipped: 0 };
    }

    // 4. 只上传变化的 blob
    const uploaded = new Map();
    let uploadedCount = 0;
    for (const p of changedPaths) {
      const info = localMap.get(p);
      const sha = await transport.createBlob(token, owner, repo, info.buf);
      uploaded.set(p, { path: p, sha, mode: info.mode, type: 'blob' });
      uploadedCount++;
    }

    // 5. 构造新 tree（以远程 tree 为基底，叠加变化 + 删除）
    // 删除的条目用 sha: null 标记，GitHub tree API 即删除该路径
    const merged = [];
    for (const [p, sha] of remoteMap) {
      if (removedPaths.includes(p)) {
        merged.push({ path: p, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const up = uploaded.get(p);
      merged.push(up || { path: p, sha, mode: '100644', type: 'blob' });
    }
    for (const [p, entry] of uploaded) {
      if (!remoteMap.has(p)) merged.push(entry);
    }

    const treeEntries = buildNestedTree(merged);
    const newTreeSha = await transport.createTree(token, owner, repo, treeEntries, remoteTreeSha);

    // 6. 建 commit，父提交为远程当前 head
    const parents = remoteHead ? [remoteHead] : [];
    const commitSha = await transport.createCommit(token, owner, repo, message, newTreeSha, parents);

    // 7. 更新 ref（非强制，保证不会丢远程历史）
    try {
      await transport.updateRef(token, owner, repo, branch, commitSha, false);
    } catch (e) {
      if (e.status === 422) {
        // 远程有新提交，需要基于新 head 重试一次
        const newHead = await transport.getRefHead(token, owner, repo, branch);
        const retryCommit = await transport.createCommit(
          token, owner, repo, message, newTreeSha, newHead ? [newHead] : []
        );
        await transport.updateRef(token, owner, repo, branch, retryCommit, false);
        return { ok: true, commitSha: retryCommit, changed: changedPaths.length, skipped: removedPaths.length, rebased: true };
      }
      throw e;
    }

    return {
      ok: true,
      commitSha,
      changed: changedPaths.length,
      skipped: removedPaths.length,
      uploaded: uploadedCount
    };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status };
  }
}

module.exports = {
  gitBlobSha,
  collectFiles,
  buildNestedTree,
  computeTreeSha,
  pushDirectory
};
