'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');

const git = require('./git');
const github = require('./github');
const safety = require('./safety');
const backup = require('./backup');
const errors = require('./errors');
const transport = require('./transport-api');
const { buildMenu } = require('./menu');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 840,
    minHeight: 600,
    title: '代码备份工具',
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  buildMenu(mainWindow);
}

/* ---------------- IPC ---------------- */

ipcMain.handle('app:checkEnv', async () => {
  const gitAvailable = await git.isGitAvailable();
  const tokenRes = await github.getToken();
  if (!tokenRes.ok) {
    return {
      ok: false,
      gitAvailable,
      authOk: false,
      error: tokenRes.error
    };
  }
  const me = await github.whoami(tokenRes.token);
  return {
    ok: gitAvailable && me.ok,
    gitAvailable,
    authOk: me.ok,
    login: me.login || null,
    name: me.name || null,
    avatarUrl: me.avatarUrl || null,
    error: me.ok ? (gitAvailable ? null : '未检测到 git，请安装 Git for Windows') : me.error
  };
});

ipcMain.handle('app:pickDirectory', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择目录',
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
  return { ok: true, dir: r.filePaths[0] };
});

ipcMain.handle('app:listRepos', async () => {
  const tokenRes = await github.getToken();
  if (!tokenRes.ok) return { ok: false, error: tokenRes.error };
  const r = await github.listRepos(tokenRes.token);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, repos: r.repos };
});

ipcMain.handle('app:preflight', async (_e, dir) => {
  const r = backup.prepare(dir, { writeGitignore: false });
  if (!r.ok) return { ok: false, error: r.error };
  return {
    ok: true,
    template: r.template,
    sensitive: r.sensitive,
    large: r.large,
    scanned: r.scanned,
    skippedDirs: r.skippedDirs,
    gitignoreExists: r.gitignoreNote
  };
});

ipcMain.handle('app:backup', async (_e, params) => {
  const tokenRes = await github.getToken();
  if (!tokenRes.ok) {
    return { ok: false, error: errors.toFriendly(new Error(tokenRes.error), tokenRes.error), log: [] };
  }
  return backup.backup({ ...params, token: tokenRes.token });
});

ipcMain.handle('app:pull', async (_e, params) => {
  const tokenRes = await github.getToken();
  if (!tokenRes.ok) {
    return { ok: false, error: errors.toFriendly(new Error(tokenRes.error), tokenRes.error), log: [] };
  }
  return backup.pull({ ...params, token: tokenRes.token });
});

/**
 * 预览合并到非空目录的影响，供界面二次确认展示。
 */
ipcMain.handle('app:previewMerge', async (_e, params) => {
  const { repoUrl, repoFullName, targetDir, ref } = params;
  try {
    const tokenRes = await github.getToken();
    if (!tokenRes.ok) {
      return { ok: false, error: tokenRes.error };
    }
    const token = tokenRes.token;

    let owner = null;
    let repo = null;
    if (repoFullName) {
      const parts = repoFullName.split('/');
      owner = parts[0];
      repo = parts.slice(1).join('/');
    } else if (repoUrl) {
      const p = github.parseRepoUrl(repoUrl);
      if (!p.ok) return { ok: false, error: p.error };
      owner = p.owner;
      repo = p.repo;
    }
    if (!owner || !repo) {
      return { ok: false, error: '请选择或输入一个仓库' };
    }

    const info = await github.getRepo(token, owner, repo);
    if (!info.ok) {
      return { ok: false, error: info.error };
    }

    const target = ref || info.repo.defaultBranch || 'main';
    const merge = await transport.previewMerge(token, owner, repo, target, targetDir);
    return { ok: true, merge, ref: target, repo: info.repo.fullName };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('app:openExternal', async (_e, url) => {
  if (typeof url === 'string' && /^https:\/\/github\.com\//.test(url)) {
    await shell.openExternal(url);
    return { ok: true };
  }
  return { ok: false };
});

/* ---------------- 生命周期 ---------------- */

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
