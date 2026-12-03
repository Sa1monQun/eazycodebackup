'use strict';

/** 把本地项目推送到指定 GitHub 仓库（走 Git Data API，绕过被封锁的 git 协议） */

const g = require('../src/main/github');
const tp = require('../src/main/transport-push');

const REPO = process.argv[2] || 'Sa1monQun/eazycodebackup';
const BRANCH = process.argv[3] || 'main';
const DIR = process.argv[4] || 'C:/Users/cx/WorkBuddy/2026-12-03-09-23-42';
const MSG = process.argv[5] || 'chore: 更新';

(async () => {
  const tk = await g.getToken();
  if (!tk.ok) {
    console.log('FAIL 取 token:', tk.error);
    process.exit(1);
  }

  const [owner, repo] = REPO.split('/');
  const r = await tp.pushDirectory({
    token: tk.token,
    owner,
    repo,
    branch: BRANCH,
    dir: DIR,
    message: MSG,
    exclude: []
  });

  if (!r.ok) {
    console.log('FAIL 推送失败:', r.error);
    process.exit(1);
  }
  console.log('推送成功');
  console.log('  commit :', r.commitSha);
  console.log('  变更  :', r.changed, '个文件');
  console.log('  删除  :', r.skipped, '个文件');
})();
