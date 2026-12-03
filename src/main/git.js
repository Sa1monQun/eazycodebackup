'use strict';

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const MAX_SNAPSHOTS = 30;
const SNAPSHOT_PREFIX = 'backup-';

/**
 * 执行一条 git 命令。
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
function git(args, cwd) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        env: {
          ...process.env,
          // 避免首次运行时 git 提示配置身份导致挂起
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: 'echo',
          LC_ALL: 'C'
        }
      },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (error.code ?? 1) : 0,
          stdout: stdout || '',
          stderr: stderr || '',
          failed: Boolean(error)
        });
      }
    );
  });
}

/** 检查 git 是否可用 */
async function isGitAvailable() {
  const r = await git(['--version'], process.cwd());
  return !r.failed;
}

/** 目录是否已是 git 仓库 */
function isRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

/**
 * 确保目录是一个 git 仓库。已有则原样返回，不做任何改动。
 */
async function ensureRepo(dir) {
  if (isRepo(dir)) {
    return { created: false };
  }
  const r = await git(['init', '-b', 'main'], dir);
  if (r.failed) {
    throw new Error(`git init 失败：${r.stderr.trim()}`);
  }
  return { created: true };
}

/**
 * 读取仓库当前的 HEAD 分支名。
 */
async function currentBranch(dir) {
  const r = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
  const name = r.stdout.trim();
  return r.failed || !name || name === 'HEAD' ? null : name;
}

/**
 * 工作区是否有未提交改动（含未跟踪文件）。
 */
async function hasChanges(dir) {
  const r = await git(['status', '--porcelain'], dir);
  return r.stdout.trim().length > 0;
}

/**
 * 查询远程仓库的实际默认分支。
 * 走 SSH，不消耗 API 配额，也不需要 token。
 * @returns {Promise<string|null>} 如 main / master
 */
async function remoteDefaultBranch(remoteUrl) {
  const r = await git(['ls-remote', '--symref', remoteUrl, 'HEAD'], process.cwd());
  if (r.failed) return null;
  const m = r.stdout.match(/ref:\s+refs\/heads\/([^\s]+)\s+HEAD/);
  return m ? m[1] : null;
}

/**
 * 列出仓库已配置的 remote。
 */
async function listRemotes(dir) {
  const r = await git(['remote'], dir);
  if (r.failed) return [];
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

/**
 * 临时 remote 名称。使用固定名避免残留多个。
 */
const TEMP_REMOTE = 'code-backup-temp';

/**
 * 用临时 remote 推送，绝不触碰用户已有的 origin。
 */
async function pushViaTempRemote(dir, remoteUrl, branch) {
  const remotes = await listRemotes(dir);
  if (!remotes.includes(TEMP_REMOTE)) {
    const add = await git(['remote', 'add', TEMP_REMOTE, remoteUrl], dir);
    if (add.failed) {
      throw new Error(`添加临时 remote 失败：${add.stderr.trim()}`);
    }
  } else {
    await git(['remote', 'set-url', TEMP_REMOTE, remoteUrl], dir);
  }

  const push = await git(['push', '-u', TEMP_REMOTE, `${branch}:${branch}`], dir);
  return { ok: !push.failed, stderr: push.stderr, stdout: push.stdout };
}

/**
 * 清理临时 remote。不动用户其他 remote。
 */
async function removeTempRemote(dir) {
  const remotes = await listRemotes(dir);
  if (remotes.includes(TEMP_REMOTE)) {
    await git(['remote', 'remove', TEMP_REMOTE], dir);
  }
}

/**
 * 从远程拉取并 rebase。用于远程已有提交的情况。
 * @returns {Promise<{ok:boolean, conflict:boolean, stderr:string}>}
 */
async function pullRebase(dir, remoteUrl, branch) {
  const remotes = await listRemotes(dir);
  if (!remotes.includes(TEMP_REMOTE)) {
    await git(['remote', 'add', TEMP_REMOTE, remoteUrl], dir);
  } else {
    await git(['remote', 'set-url', TEMP_REMOTE, remoteUrl], dir);
  }
  const r = await git(['pull', '--rebase', TEMP_REMOTE, branch], dir);
  const text = `${r.stdout}\n${r.stderr}`.toLowerCase();
  const conflict = text.includes('conflict') || text.includes('could not apply');
  return { ok: !r.failed, conflict, stderr: r.stderr, stdout: r.stdout };
}

/**
 * 提交所有改动。
 * @param {string} message
 */
async function commitAll(dir, message) {
  const add = await git(['add', '-A'], dir);
  if (add.failed) {
    throw new Error(`git add 失败：${add.stderr.trim()}`);
  }
  const r = await git(['commit', '-m', message], dir);
  return { ok: !r.failed, stdout: r.stdout, stderr: r.stderr };
}

/**
 * 生成快照 tag 名：backup-YYYYMMDD-HHmmss
 */
function snapshotTagName(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${SNAPSHOT_PREFIX}${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 创建快照 tag（轻量 tag，不产生额外提交）。
 */
async function createSnapshot(dir, tag) {
  const r = await git(['tag', tag], dir);
  return { ok: !r.failed, stderr: r.stderr };
}

/**
 * 列出本地快照 tag，按时间倒序（新的在前）。
 */
async function listSnapshots(dir) {
  const r = await git(['tag', '--list', `${SNAPSHOT_PREFIX}*`, '--sort=-creatordate'], dir);
  if (r.failed) return [];
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

/**
 * 清理超出保留数量的快照，本地与远程同步删除。
 * @param {string} dir
 * @param {string} remoteUrl
 * @param {number} keep
 */
async function pruneSnapshots(dir, remoteUrl, keep = MAX_SNAPSHOTS) {
  const tags = await listSnapshots(dir);
  if (tags.length <= keep) {
    return { removed: [], kept: tags.length };
  }
  const excess = tags.slice(keep);
  const removed = [];
  for (const tag of excess) {
    const local = await git(['tag', '-d', tag], dir);
    if (!local.failed) {
      // 远程删除失败不应阻塞，仅记录
      const remote = await git(['push', TEMP_REMOTE, '--delete', tag], dir);
      removed.push({ tag, remoteDeleted: !remote.failed });
    }
  }
  return { removed, kept: keep };
}

/**
 * 克隆仓库到指定目录。目标目录必须为空或不存在。
 * @param {string} url
 * @param {string} targetDir
 */
async function clone(url, targetDir) {
  const r = await git(['clone', url, targetDir], process.cwd());
  return { ok: !r.failed, stdout: r.stdout, stderr: r.stderr };
}

/**
 * 仓库是否为空（没有任何提交）。
 */
async function isEmptyRepo(dir) {
  const r = await git(['rev-parse', '--verify', 'HEAD'], dir);
  return r.failed;
}

module.exports = {
  git,
  isGitAvailable,
  isRepo,
  ensureRepo,
  currentBranch,
  hasChanges,
  remoteDefaultBranch,
  listRemotes,
  pushViaTempRemote,
  removeTempRemote,
  pullRebase,
  commitAll,
  snapshotTagName,
  createSnapshot,
  listSnapshots,
  pruneSnapshots,
  clone,
  isEmptyRepo,
  MAX_SNAPSHOTS,
  TEMP_REMOTE
};
