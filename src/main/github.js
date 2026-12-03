'use strict';

const { execFile } = require('child_process');

const API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/**
 * 从 Git Credential Manager 取已缓存的 GitHub token。
 *
 * 关键点：不做任何密码学处理，token 只在内存中短暂存在，
 * 落地由 GCM 负责（Windows 凭据管理器）。
 *
 * @returns {Promise<{ok:boolean, token?:string, username?:string, error?:string}>}
 */
function getToken() {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['credential', 'fill'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C'
        }
      },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, error: '未能从 Git Credential Manager 获取凭据，请先在 Git for Windows 中登录 GitHub' });
          return;
        }
        const text = stdout || '';
        const tokenMatch = text.match(/^password=(.*)$/m);
        const userMatch = text.match(/^username=(.*)$/m);
        if (!tokenMatch || !tokenMatch[1].trim()) {
          resolve({ ok: false, error: 'Git Credential Manager 未返回可用凭据，请先登录 GitHub' });
          return;
        }
        resolve({
          ok: true,
          token: tokenMatch[1].trim(),
          username: userMatch ? userMatch[1].trim() : null
        });
      }
    );

    // git credential fill 会从 stdin 读取请求
    child.stdin.write('protocol=https\nhost=github.com\n\n');
    child.stdin.end();
  });
}

/**
 * 调用 GitHub API。
 * @param {string} method
 * @param {string} apiPath
 * @param {object|null} body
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
  const timer = setTimeout(() => controller.abort(), 30000);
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
    return {
      ok: res.ok,
      status: res.status,
      data,
      raw: text,
      headers: res.headers
    };
  } catch (e) {
    const aborted = e.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      data: null,
      raw: aborted ? '请求超时（30s）' : `网络请求失败：${e.message}`
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 校验 token 并返回当前账号信息。
 */
async function whoami(token) {
  const r = await api(token, 'GET', '/user');
  if (!r.ok) {
    return { ok: false, error: r.status === 401 ? 'GitHub 凭据已失效，请重新登录' : `验证失败：${r.raw}` };
  }
  return {
    ok: true,
    login: r.data.login,
    name: r.data.name,
    avatarUrl: r.data.avatar_url
  };
}

/**
 * 列出当前账号可见的仓库（自己的 + 有权限的）。
 * 默认排除已归档仓库（archived 为只读，不适合作为备份目标）。
 *
 * @param {number} perPage
 * @param {boolean} includeArchived
 */
async function listRepos(token, perPage = 100, includeArchived = false) {
  const r = await api(
    token,
    'GET',
    `/user/repos?per_page=${perPage}&sort=updated&affiliation=owner,collaborator,organization_member`
  );
  if (!r.ok) {
    return { ok: false, error: `获取仓库列表失败：${r.raw}` };
  }
  const repos = r.data
    .filter((x) => includeArchived || !x.archived)
    .map((x) => ({
      fullName: x.full_name,
      name: x.name,
      owner: x.owner.login,
      private: x.private,
      archived: x.archived,
      defaultBranch: x.default_branch,
      cloneUrl: x.clone_url,
      sshUrl: x.ssh_url,
      updatedAt: x.updated_at,
      description: x.description
    }));
  return { ok: true, repos };
}

/**
 * 创建仓库。默认私有。
 * @param {object} opts { name, description, private }
 */
async function createRepo(token, opts) {
  const name = (opts.name || '').trim();
  if (!name) {
    return { ok: false, error: '仓库名不能为空' };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return { ok: false, error: '仓库名只能包含字母、数字、点、下划线和连字符' };
  }
  const body = {
    name,
    description: opts.description || '',
    private: opts.private !== false,
    // GitHub 对完全空的仓库禁止 Git Data API 操作（409 Git Repository is empty），
    // 因此必须让 GitHub 生成初始提交，仓库才可被 API 写入。
    auto_init: true,
    has_issues: true,
    has_wiki: false
  };
  const r = await api(token, 'POST', '/user/repos', body);
  if (!r.ok) {
    const msg = r.data && r.data.message ? r.data.message : r.raw;
    let hint = `创建仓库失败：${msg}`;
    const lower = msg.toLowerCase();
    if (lower.includes('secondary rate limit') || lower.includes('temporarily blocked')) {
      hint = '创建仓库失败：触发了 GitHub 二级速率限制，暂时禁止创建内容。这是频繁操作的保护机制，稍等几分钟重试即可。';
    } else if (r.status === 422) {
      hint = '创建仓库失败：仓库名可能已存在，或名称不符合 GitHub 规则';
    } else if (r.status === 403) {
      const scope = (r.headers && r.headers.get('x-oauth-scopes')) || '';
      hint = scope.includes('repo')
        ? '创建仓库失败：权限不足或触发速率限制，稍后重试'
        : '创建仓库失败：当前凭据缺少建仓权限';
    } else if (r.status === 401) {
      hint = '创建仓库失败：凭据已失效，请重新登录 GitHub';
    }
    return { ok: false, error: hint, status: r.status };
  }
  return {
    ok: true,
    repo: {
      fullName: r.data.full_name,
      name: r.data.name,
      owner: r.data.owner.login,
      private: r.data.private,
      defaultBranch: r.data.default_branch,
      sshUrl: r.data.ssh_url,
      cloneUrl: r.data.clone_url
    }
  };
}

/**
 * 删除仓库。用于清理测试用仓库。
 * 需要 delete_repo scope。
 */
async function deleteRepo(token, fullName) {
  const r = await api(token, 'DELETE', `/repos/${fullName}`);
  return { ok: r.ok || r.status === 204, status: r.status, error: r.ok ? null : r.raw };
}

/**
 * 归档仓库。
 *
 * 只需 repo scope（比删除所需的 delete_repo scope 宽松），
 * 归档后仓库变为只读并从常规列表中淡出，数据仍保留。
 */
async function archiveRepo(token, fullName) {
  const r = await api(token, 'PATCH', `/repos/${fullName}`, { archived: true });
  if (!r.ok) {
    const msg = r.data && r.data.message ? r.data.message : r.raw;
    return { ok: false, error: `归档失败：${msg}`, status: r.status };
  }
  return { ok: true, archived: r.data.archived };
}

/**
 * 取消归档。
 */
async function unarchiveRepo(token, fullName) {
  const r = await api(token, 'PATCH', `/repos/${fullName}`, { archived: false });
  if (!r.ok) {
    const msg = r.data && r.data.message ? r.data.message : r.raw;
    return { ok: false, error: `取消归档失败：${msg}`, status: r.status };
  }
  return { ok: true, archived: r.data.archived };
}

/**
 * 查询单个仓库信息，用于校验手输 URL 是否有效。
 */
async function getRepo(token, owner, repo) {
  const r = await api(token, 'GET', `/repos/${owner}/${repo}`);
  if (!r.ok) {
    return { ok: false, error: `仓库 ${owner}/${repo} 不存在或无权访问`, status: r.status };
  }
  return {
    ok: true,
    repo: {
      fullName: r.data.full_name,
      private: r.data.private,
      defaultBranch: r.data.default_branch,
      sshUrl: r.data.ssh_url,
      cloneUrl: r.data.clone_url
    }
  };
}

/**
 * 从用户输入的 URL 中解析 owner/repo 与协议类型。
 * 支持 https://github.com/owner/repo(.git)、git@github.com:owner/repo.git、SSH 端口形式。
 */
function parseRepoUrl(input) {
  const text = (input || '').trim();
  if (!text) return { ok: false, error: '请输入仓库地址' };

  // SSH: git@github.com:owner/repo.git
  const sshMatch = text.match(/^(?:ssh:\/\/)?git@([^:\/]+)[:\/]([^\/]+)\/([^\/]+?)(?:\.git)?$/);
  if (sshMatch) {
    return { ok: true, host: sshMatch[1], owner: sshMatch[2], repo: sshMatch[3], ssh: true };
  }

  // HTTPS
  const httpsMatch = text.match(/^https?:\/\/([^\/]+)\/([^\/]+)\/([^\/]+?)(?:\.git)?(?:\/.*)?$/);
  if (httpsMatch) {
    return { ok: true, host: httpsMatch[1], owner: httpsMatch[2], repo: httpsMatch[3], ssh: false };
  }

  // 短格式 owner/repo
  const shortMatch = text.match(/^([^\/\s]+)\/([^\/\s]+?)(?:\.git)?$/);
  if (shortMatch) {
    return { ok: true, host: 'github.com', owner: shortMatch[1], repo: shortMatch[2], ssh: true };
  }

  return { ok: false, error: '无法识别的仓库地址格式' };
}

/**
 * 生成用于 git 操作的 SSH 地址。
 */
function toSshUrl(owner, repo, host = 'github.com') {
  return `git@${host}:${owner}/${repo}.git`;
}

module.exports = {
  getToken,
  api,
  whoami,
  listRepos,
  createRepo,
  deleteRepo,
  archiveRepo,
  unarchiveRepo,
  getRepo,
  parseRepoUrl,
  toSshUrl,
  API_BASE
};
