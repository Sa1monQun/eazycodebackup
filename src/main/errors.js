'use strict';

/**
 * 错误分类：把 git / GitHub 的原始报错映射为「原因 + 可执行的下一步」。
 * 每条建议都必须告诉用户具体该做什么，而不是复述错误。
 */

const CATEGORIES = {
  ssh_not_configured: {
    title: 'SSH 认证未配置或密钥无效',
    hint: '检查 ~/.ssh/config 中是否有 github.com 的 Host 配置，并确认私钥文件存在。可运行 `ssh -T git@github.com` 验证。'
  },
  network: {
    title: '无法连接 GitHub',
    hint: '检查网络连通性与代理设置。本工具通过 api.github.com 传输，请确认该域名未被代理拦截。'
  },
  repo_not_found: {
    title: '仓库不存在或无权访问',
    hint: '确认仓库名拼写正确；私有仓库需要确认当前账号有访问权限。'
  },
  permission_denied: {
    title: '权限不足',
    hint: '确认当前账号对该仓库有写权限。若是组织仓库，请检查仓库权限设置或联系管理员。'
  },
  account_suspended: {
    title: '账号状态异常',
    hint: '登录 GitHub 网页确认账号是否被封禁、是否需要完成邮箱验证或二次验证。'
  },
  auth_failed: {
    title: '身份认证失败',
    hint: '运行 `git credential fill` 确认凭据是否有效，或重新登录 Git for Windows 使凭据刷新。'
  },
  large_file: {
    title: '存在超过 100MB 的文件',
    hint: 'GitHub 硬限制单文件 100MB。请配置 Git LFS，或将大文件移出仓库后重试。'
  },
  conflict: {
    title: '存在合并冲突',
    hint: '手动解决冲突后重新提交。可运行 `git status` 查看冲突文件。'
  },
  dirty_worktree: {
    title: '本地存在未提交的改动',
    hint: '请先处理这些改动（提交或暂存），或使用 git stash 后再试。'
  },
  nothing_to_commit: {
    title: '没有需要备份的改动',
    hint: '本地内容与上次提交完全一致，无需备份。'
  },
  remote_conflict: {
    title: '远程已有提交，本地历史不同',
    hint: '程序已尝试 rebase 合并但未成功。请手动处理后重试，或先拉取远程分支。'
  },
  directory_not_empty: {
    title: '目标目录非空',
    hint: '为避免覆盖已有数据，程序拒绝向非空目录写入。请选择一个空目录。'
  },
  not_a_repo: {
    title: '该目录不是 git 仓库',
    hint: '请选择一个有效的项目目录。'
  },
  git_missing: {
    title: '未检测到 git',
    hint: '请先安装 Git for Windows 并确保 git 已加入 PATH。本工具用 git 在本地保留完整提交历史。'
  },
  api_error: {
    title: 'GitHub API 请求失败',
    hint: '请稍后重试。若持续失败，可能是网络问题或 API 限流。'
  },
  rate_limited: {
    title: '触发 GitHub 速率限制',
    hint: '短时间内操作过于频繁触发了保护机制。等待几分钟后再试；若频繁出现，请减少连续备份的次数。'
  },
  empty_repo: {
    title: '远程仓库为空',
    hint: 'GitHub 不允许对完全空的仓库使用 Git Data API。请先在 GitHub 网页上给该仓库创建一个初始提交，或改用其他仓库。'
  },
  invalid_object: {
    title: 'Git 对象校验失败',
    hint: '上传到 GitHub 的文件对象无效，通常是文件内容在读取过程中被改动。请重试一次，若持续失败请检查磁盘状态。'
  },
  ref_exists: {
    title: '分支或标签已存在',
    hint: '目标分支或标签名已被占用。请换一个名称，或选择其他仓库。'
  },
  merge_conflict: {
    title: '合并时存在类型冲突',
    hint: '同一路径在本地和远程一个是文件、一个目录，无法正常合并。请先手动处理这些冲突路径，或改选空目录。'
  },
  unknown: {
    title: '操作失败',
    hint: '请查看下方原始输出以定位问题。'
  }
};

/**
 * 从 stderr 文本中识别错误类别。
 * @param {string} output git stderr 或 API 错误体
 * @returns {string} CATEGORIES 的 key
 */
function classify(output) {
  const text = (output || '').toLowerCase();

  // 顺序有讲究：先判具体特征，避免被宽泛规则截获
  if (text.includes('permission denied (publickey)')) return 'ssh_not_configured';
  if (text.includes('could not read from remote repository') && text.includes('permission denied')) {
    return 'ssh_not_configured';
  }
  if (text.includes('host key verification failed')) return 'ssh_not_configured';
  if (text.includes('bad permissions') || text.includes('unprotected private key')) {
    return 'ssh_not_configured';
  }
  if (text.includes('account suspended') || text.includes('account has been suspended') ||
      text.includes('account was suspended')) {
    return 'account_suspended';
  }
  if (text.includes('could not resolve host') || text.includes('failed to connect') ||
      text.includes('connection timed out') || text.includes('connection refused') ||
      text.includes('network is unreachable') || text.includes('timed out')) {
    return 'network';
  }
  if (text.includes('authentication failed') || text.includes('invalid username or password') ||
      text.includes('terminal prompts disabled') || text.includes('403 forbidden')) {
    return 'auth_failed';
  }
  if (text.includes('repository not found') || text.includes('not found') && text.includes('remote:')) {
    return 'repo_not_found';
  }
  if (text.includes('permission to') && text.includes('denied')) return 'permission_denied';
  if (text.includes('write access to repository not granted') ||
      text.includes('resource not accessible by integration')) {
    return 'permission_denied';
  }
  if (text.includes('exceeds the maximum allowed size') ||
      text.includes('large file') || text.includes('100mb')) {
    return 'large_file';
  }
  if (text.includes('conflict') || text.includes('automatic merge failed') ||
      text.includes('could not apply') || text.includes('failed to push some refs')) {
    return 'conflict';
  }
  if (text.includes('nothing to commit') || text.includes('nothing added to commit') ||
      text.includes('working tree clean')) {
    return 'nothing_to_commit';
  }
  if (text.includes('local changes') && text.includes('would be overwritten') ||
      text.includes('please commit your changes')) {
    return 'dirty_worktree';
  }
  if (text.includes('non-fast-forward') || text.includes('fetch first') ||
      text.includes('rejected') && text.includes('non-ff')) {
    return 'remote_conflict';
  }
  if (text.includes('secondary rate limit') || text.includes('temporarily blocked') ||
      text.includes('rate limit exceeded') || text.includes('abuse detection')) {
    return 'rate_limited';
  }
  // GitHub API 特有：空仓库禁用 Git Data API
  if (text.includes('git repository is empty')) return 'empty_repo';
  // blob/tree/commit 的 sha 校验失败
  if (text.includes('is not a valid tree') || text.includes('is not a valid blob') ||
      text.includes('is not a valid commit')) return 'invalid_object';
  // 非快进：远程有新提交
  if (text.includes('not a fast-forward') || text.includes('update is not a fast forward')) {
    return 'remote_conflict';
  }
  if (text.includes('reference already exists')) return 'ref_exists';
  // 解包时的类型冲突：本地是目录、远程是文件
  if (text.includes("can't remove already-existing dir") ||
      text.includes('cannot remove already-existing') ||
      text.includes('is a directory') && text.includes('cannot')) {
    return 'merge_conflict';
  }
  if (text.includes('not a git repository')) return 'not_a_repo';

  return 'unknown';
}

/**
 * 把任意错误转成 { ok:false, category, title, hint, detail } 结构。
 * @param {Error|string} err
 * @param {string} [detail] 原始输出
 */
function toFriendly(err, detail) {
  const raw = detail || (err && err.message) || String(err);
  const key = classify(raw);
  const c = CATEGORIES[key];
  return {
    ok: false,
    category: key,
    title: c.title,
    hint: c.hint,
    detail: String(raw).trim()
  };
}

module.exports = { classify, toFriendly, CATEGORIES };
