'use strict';

const fs = require('fs');
const path = require('path');

const git = require('./git');
const github = require('./github');
const safety = require('./safety');
const errors = require('./errors');
const transport = require('./transport-api');
const transportPush = require('./transport-push');

/**
 * 校验本地目录可用。
 */
function validateSourceDir(dir) {
  if (!dir) return { ok: false, error: '请选择本地目录' };
  if (!fs.existsSync(dir)) return { ok: false, error: `目录不存在：${dir}` };
  if (!fs.statSync(dir).isDirectory()) return { ok: false, error: '所选路径不是目录' };
  try {
    const entries = fs.readdirSync(dir);
    if (entries.length === 0) {
      return { ok: false, error: '所选目录为空，没有可备份的内容' };
    }
  } catch (e) {
    return { ok: false, error: `无法读取目录：${e.message}` };
  }
  return { ok: true };
}

/**
 * 校验克隆目标目录。
 *
 * @param {string} dir
 * @param {boolean} allowMerge 允许合并到非空目录
 * @returns {{ok:boolean, exists?:boolean, empty?:boolean, entries?:string[]}}
 */
function validateTargetDir(dir, allowMerge = false) {
  if (!dir) return { ok: false, error: '请选择目标文件夹' };
  if (!fs.existsSync(dir)) return { ok: true, exists: false, empty: true };
  if (!fs.statSync(dir).isDirectory()) return { ok: false, error: '目标路径不是目录' };
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, error: `无法读取目标目录：${e.message}` };
  }
  if (entries.length > 0) {
    if (!allowMerge) {
      return {
        ok: false,
        error: '目标目录非空，为避免覆盖已有数据已停止。请选择一个空目录。'
      };
    }
    return { ok: true, exists: true, empty: false, entries };
  }
  return { ok: true, exists: true, empty: true };
}

/**
 * 准备阶段：生成 .gitignore、预检。
 */
function prepare(dir, opts = {}) {
  const v = validateSourceDir(dir);
  if (!v.ok) return { ok: false, stage: 'validate', ...v };

  const report = safety.preflight(dir, {
    includeSensitive: opts.includeSensitive || []
  });

  let gitignoreWritten = false;
  let gitignoreNote = report.gitignoreExists ? '目录已有 .gitignore，保持不变' : '';
  if (!report.gitignoreExists && opts.writeGitignore !== false) {
    const w = safety.writeGitignore(dir, report.template.content);
    gitignoreWritten = w.written;
    if (!w.written) gitignoreNote = w.reason;
  }

  return {
    ok: true,
    stage: 'prepare',
    template: report.template,
    gitignoreWritten,
    gitignoreNote,
    sensitive: report.sensitive,
    large: report.large,
    scanned: report.scanned,
    skippedDirs: report.skippedDirs
  };
}

/**
 * 解析推送目标：确定 owner/repo 与分支。
 */
async function resolvePushTarget(target, token) {
  if (target.mode === 'new') {
    const res = await github.createRepo(token, {
      name: target.repoName,
      description: target.description,
      private: target.isPrivate !== false
    });
    if (!res.ok) return { ok: false, error: res.error };
    const parts = res.repo.fullName.split('/');
    return {
      ok: true,
      owner: parts[0],
      repo: parts.slice(1).join('/'),
      fullName: res.repo.fullName,
      branch: res.repo.defaultBranch || 'main',
      created: true,
      isPrivate: res.repo.private
    };
  }

  // 已有仓库
  let owner = null;
  let repo = null;
  if (target.repoFullName) {
    const parts = target.repoFullName.split('/');
    owner = parts[0];
    repo = parts.slice(1).join('/');
  } else if (target.repoUrl) {
    const p = github.parseRepoUrl(target.repoUrl);
    if (!p.ok) return { ok: false, error: p.error };
    owner = p.owner;
    repo = p.repo;
  }
  if (!owner || !repo) {
    return { ok: false, error: '请选择或输入一个目标仓库' };
  }

  const res = await github.getRepo(token, owner, repo);
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return {
    ok: true,
    owner,
    repo,
    fullName: res.repo.fullName,
    branch: res.repo.defaultBranch || 'main',
    created: false,
    isPrivate: res.repo.private
  };
}

/**
 * 执行一次备份（通过 Git Data API）。
 *
 * @param {object} params
 *   - dir: 本地目录
 *   - target: { mode:'new'|'existing', repoName, repoUrl, repoFullName, isPrivate, description }
 *   - token: GitHub token
 *   - includeSensitive: 用户勾选纳入的敏感文件名
 *   - writeGitignore: 是否生成 .gitignore
 *   - keepSnapshots: 保留快照数
 */
async function backup(params) {
  const {
    dir,
    target,
    token,
    includeSensitive = [],
    writeGitignore = true,
    keepSnapshots = git.MAX_SNAPSHOTS,
    message
  } = params;

  const log = [];
  const step = (s) => log.push(s);

  try {
    // 1. 预检
    step('预检目录');
    const prep = prepare(dir, { writeGitignore, includeSensitive });
    if (!prep.ok) {
      return { ok: false, stage: 'prepare', error: prep.error, log };
    }
    step(`识别为 ${prep.template.label} 项目${prep.gitignoreWritten ? '，已生成 .gitignore' : ''}`);
    if (prep.sensitive.length) {
      step(`默认排除 ${prep.sensitive.length} 个敏感文件`);
    }
    if (prep.large.length) {
      step(`跳过 ${prep.large.length} 个超过 100MB 的文件`);
    }

    // 2. 解析目标（新建仓库在这一步完成）
    step('确定远程目标');
    const targetInfo = await resolvePushTarget(target, token);
    if (!targetInfo.ok) {
      return { ok: false, stage: 'target', error: targetInfo.error, log };
    }
    const { owner, repo, branch, fullName } = targetInfo;
    step(`目标 ${fullName}（分支 ${branch}）${targetInfo.created ? '，已创建' : ''}`);

    // 3. 确保本地是 git 仓库（保留本地完整历史）
    const repoState = await git.ensureRepo(dir);
    if (repoState.created) {
      step('已初始化本地 git 仓库');
    } else {
      step('复用已有本地 git 仓库');
    }

    // 4. 本地提交（用 git 保留完整历史）
    step('提交本地改动');
    const changed = await git.hasChanges(dir);
    let committed = false;
    if (changed) {
      const msg = message || `备份 ${new Date().toLocaleString('zh-CN')}`;
      const commitResult = await git.commitAll(dir, msg);
      if (!commitResult.ok) {
        return {
          ok: false,
          stage: 'commit',
          error: errors.toFriendly(new Error(commitResult.stderr), commitResult.stderr),
          log
        };
      }
      committed = true;
      step('提交完成');
    } else {
      step('无改动，跳过本地提交');
    }

    // 5. 通过 API 推送
    step('推送到远程');
    const exclude = [
      ...prep.sensitive.map((s) => s.path),
      ...prep.large.map((l) => l.path)
    ];
    const pushResult = await transportPush.pushDirectory({
      token,
      owner,
      repo,
      branch,
      dir,
      message: message || `备份 ${new Date().toLocaleString('zh-CN')}`,
      exclude
    });
    if (!pushResult.ok) {
      return {
        ok: false,
        stage: 'push',
        error: errors.toFriendly(new Error(pushResult.error), pushResult.error),
        log
      };
    }
    if (pushResult.unchanged) {
      step('远程内容已是最新，无变更');
    } else {
      step(`推送成功（${pushResult.changed} 个新增/修改，${pushResult.skipped} 个删除）`);
    }

    // 6. 快照 tag
    step('创建快照');
    const tag = git.snapshotTagName();
    const headSha = pushResult.commitSha ||
      await transport.getRefHead(token, owner, repo, branch);
    let tagCreated = false;
    if (headSha) {
      try {
        await transport.createRef(token, owner, repo, `refs/tags/${tag}`, headSha);
        tagCreated = true;
        step(`快照 ${tag}`);
      } catch (e) {
        step('快照创建失败（推送内容不受影响）');
      }
    } else {
      step('远程无提交头，跳过快照');
    }

    // 7. 清理旧快照
    step('清理旧快照');
    const tags = await transport.listTags(token, owner, repo);
    const snapshots = tags.filter((t) => t.startsWith('backup-')).sort().reverse();
    let removed = 0;
    if (snapshots.length > keepSnapshots) {
      for (const old of snapshots.slice(keepSnapshots)) {
        if (await transport.deleteRef(token, owner, repo, `tags/${old}`)) {
          removed++;
        }
      }
      step(`已删除 ${removed} 个旧快照，保留最近 ${keepSnapshots} 个`);
    } else {
      step(`快照数 ${snapshots.length}，无需清理`);
    }

    return {
      ok: true,
      stage: 'done',
      tag: tagCreated ? tag : null,
      branch,
      repo: { owner, repo, fullName, isPrivate: targetInfo.isPrivate },
      committed,
      changed: pushResult.changed,
      skipped: pushResult.skipped,
      snapshotsKept: Math.min(snapshots.length, keepSnapshots),
      snapshotsRemoved: removed,
      log
    };
  } catch (e) {
    return {
      ok: false,
      stage: 'exception',
      error: errors.toFriendly(e, e.stack || e.message),
      log
    };
  }
}

/**
 * 执行一次拉取（通过 API 下载 tarball）。
 *
 * @param {object} params
 *   - repoUrl / repoFullName: 来源仓库
 *   - targetDir: 本地目标目录
 *   - token: GitHub token
 *   - ref: 指定分支或快照 tag
 *   - allowMerge: 允许合并到非空目录（用户已在界面二次确认）
 */
async function pull(params) {
  const { repoUrl, repoFullName, targetDir, token, ref, allowMerge = false } = params;
  const log = [];
  const step = (s) => log.push(s);

  try {
    const v = validateTargetDir(targetDir, allowMerge);
    if (!v.ok) {
      return {
        ok: false,
        stage: 'validate',
        error: {
          ok: false,
          category: 'directory_not_empty',
          title: '目标目录不可用',
          hint: v.error,
          detail: v.error
        },
        log
      };
    }

    let owner = null;
    let repo = null;
    let branch = null;

    if (repoFullName) {
      step(`读取仓库信息 ${repoFullName}`);
      const parts = repoFullName.split('/');
      owner = parts[0];
      repo = parts.slice(1).join('/');
    } else if (repoUrl) {
      const p = github.parseRepoUrl(repoUrl);
      if (!p.ok) {
        return {
          ok: false,
          stage: 'repo',
          error: { ok: false, category: 'unknown', title: '地址格式错误', hint: p.error, detail: p.error },
          log
        };
      }
      owner = p.owner;
      repo = p.repo;
    }

    if (!owner || !repo) {
      return {
        ok: false,
        stage: 'repo',
        error: { ok: false, category: 'unknown', title: '未指定仓库', hint: '请选择或输入一个仓库', detail: 'no repo specified' },
        log
      };
    }

    // 校验仓库存在且可访问
    const info = await github.getRepo(token, owner, repo);
    if (!info.ok) {
      return {
        ok: false,
        stage: 'repo',
        error: errors.toFriendly(new Error(info.error), info.error),
        log
      };
    }
    branch = info.repo.defaultBranch || 'main';
    const target = ref || branch;

    // 目标非空时，先算出合并影响，供界面二次确认与日志说明
    let merge = null;
    if (!v.empty) {
      step('检查目标目录内容');
      merge = await transport.previewMerge(token, owner, repo, target, targetDir);
      step(`将覆盖 ${merge.willOverwrite.length} 个同名文件，保留 ${merge.willKeep.length} 个本地独有文件`);
      if (merge.conflicts.length) {
        step(`检测到 ${merge.conflicts.length} 处类型冲突`);
      }
    }

    step(`下载 ${owner}/${repo}@${target}`);
    fs.mkdirSync(targetDir, { recursive: true });
    await transport.pullViaApi(token, owner, repo, target, targetDir);
    step('下载并解包完成');

    return {
      ok: true,
      stage: 'done',
      repo: { owner, repo, fullName: info.repo.fullName },
      branch: target,
      targetDir,
      merged: merge ? true : false,
      merge,
      log
    };
  } catch (e) {
    return {
      ok: false,
      stage: 'exception',
      error: errors.toFriendly(e, e.stack || e.message),
      log
    };
  }
}

module.exports = {
  prepare,
  backup,
  pull,
  validateSourceDir,
  validateTargetDir,
  resolvePushTarget
};
