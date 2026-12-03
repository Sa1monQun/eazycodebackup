'use strict';

/**
 * 创建 GitHub Release 并上传安装包。
 *
 * 说明：GitHub Packages 是面向依赖包的注册表（npm/Maven/Docker 等），
 * 二进制安装包应发布到 Releases —— 用户从 Releases 页面下载。
 *
 * 用法：node scripts/release.js <版本号> <安装包路径>
 */

const g = require('../src/main/github');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const VERSION = process.argv[2] || 'v1.0.0';
const ASSET = process.argv[3] || 'dist/CodeBackupTool-1.0.0-setup.exe';

const RELEASE_NOTES = `## 代码备份工具 v1.0.0

把本地代码备份到 GitHub，也能从 GitHub 拉回来继续改的 Windows 桌面工具。

### 下载

\`CodeBackupTool-1.0.0-setup.exe\` — Windows x64 安装包（约 78 MB）

**前置条件**：需自行安装 [Git for Windows](https://gitforwindows.org/)，
它同时承担本地 git 操作与 GitHub 登录两项职责。

### 这个版本能做什么

**备份到 GitHub**
- 可新建仓库（默认私有）或备份到已有仓库
- 自动识别 Node / Python / Java / Go / Rust / PHP / C# 项目并生成对应 \`.gitignore\`
- 尊重你自己写的 \`.gitignore\`，排除掉的文件不会被上传
- 敏感文件（\`.env\`、\`*.pem\`、\`id_rsa\` 等）默认不上传，可逐一勾选纳入
- 超过 100MB 的文件提交前拦截并列出
- 每次备份打时间戳快照标签（\`backup-YYYYMMDD-HHmmss\`），默认保留最近 30 个

**从 GitHub 拉取**
- 目标目录非空时可选择「合并到已有内容」，覆盖前弹出确认框列出完整影响清单
- 拉取只覆盖工作树文件，\`.git\` 完好，\`git status\` 正常显示改动

**登录方式**
复用 Git for Windows 内置的 Git Credential Manager，**无需注册 GitHub 开发者应用，
无需手动粘贴 token，无需配置 SSH 密钥**。

**网络兼容性**
推拉全部走 \`api.github.com\`（Git Data API + tarball），不依赖 \`github.com\` 主机的
git 协议 —— 在屏蔽了 git 协议主机的企业网络下同样可用。

### 已知限制

- 安装包未做代码签名，首次运行 Windows 可能显示 SmartScreen 提示
- 拉取得到的是文件快照，不含 \`.git\` 目录
- 需要本机安装 Git for Windows

完整说明见 [README](https://github.com/Sa1monQun/eazycodebackup#readme)。
`;

/**
 * 上传 Release 资源。
 *
 * 两个实测得出的关键点：
 *   1. GitHub 的 assets 端点接受**裸二进制 body**（配合 Content-Type）。
 *      用 multipart/form-data 反而会被代理改写导致 "Bad Size"。
 *   2. **不能带自定义 User-Agent** —— 带上了会被路由到要求 multipart 的
 *      旧版端点，报 "Multipart form data required"。去掉即可。
 */
async function uploadAsset(token, uploadUrl, filePath) {
  const fileName = path.basename(filePath);
  const stat = fs.statSync(filePath);

  // upload_url 末尾带 RFC 6570 模板标记 {?name,label}，必须先剥掉，
  // 否则会被编码进路径变成 assets%7B，导致 GitHub 报 "Multipart form data required"
  const url = new URL(uploadUrl.replace(/\{[^}]*\}$/, ''));
  url.searchParams.set('name', fileName);

  console.log(`  上传 ${fileName}（${(stat.size / 1024 / 1024).toFixed(1)} MB）...`);

  const buf = fs.readFileSync(filePath);

  return new Promise((resolve) => {
    const req = https.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(buf.length)
        },
        timeout: 900000
      },
      (res) => {
        let text = '';
        res.on('data', (c) => { text += c.toString(); });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            let data = null;
            try { data = JSON.parse(text); } catch { /* 非 JSON */ }
            resolve({ ok: true, asset: data });
          } else {
            resolve({ ok: false, error: `HTTP ${res.statusCode}: ${text.slice(0, 300)}` });
          }
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(new Error('上传超时')); });
    req.end(buf);
  });
}

(async () => {
  if (!fs.existsSync(ASSET)) {
    console.log('FAIL 安装包不存在:', ASSET);
    process.exit(1);
  }

  const tk = await g.getToken();
  if (!tk.ok) {
    console.log('FAIL 取 token:', tk.error);
    process.exit(1);
  }
  const token = tk.token;

  console.log('=== 创建 Release ===');
  // 检查是否已存在同名 tag
  const existing = await g.api(token, 'GET', '/repos/Sa1monQun/eazycodebackup/releases/tags/' + VERSION);
  let release;
  if (existing.ok) {
    console.log('  Release 已存在，改为更新');
    release = existing.data;
  } else {
    const created = await g.api(token, 'POST', '/repos/Sa1monQun/eazycodebackup/releases', {
      tag_name: VERSION,
      name: '代码备份工具 ' + VERSION,
      body: RELEASE_NOTES,
      draft: false,
      prerelease: false,
      make_latest: 'true'
    });
    if (!created.ok) {
      console.log('FAIL 创建 Release:', created.raw.slice(0, 300));
      process.exit(1);
    }
    release = created.data;
    console.log('  已创建:', release.html_url);
  }

  console.log('\n=== 上传安装包 ===');
  const up = await uploadAsset(token, release.upload_url, ASSET);
  if (!up.ok) {
    console.log('FAIL 上传失败:', up.error);
    process.exit(1);
  }
  console.log('  上传成功');
  console.log('  资源地址:', up.asset.browser_download_url);

  console.log('\n=== 结果 ===');
  console.log('Release :', release.html_url);
  console.log('下载   :', up.asset.browser_download_url);
  console.log('大小   :', (up.asset.size / 1024 / 1024).toFixed(1), 'MB');
  console.log('下载次数:', up.asset.download_count);
})();
