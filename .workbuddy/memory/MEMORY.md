# 项目长期记忆

## 项目：代码备份工具

Windows 桌面应用（Electron 33 + 原生 JS），本地代码备份到 GitHub / 从 GitHub 拉取。

### 用户的 GitHub 环境（重要，勿重新假设）

- 账号：`Sa1monQun`，git 身份 `salmonqun@gmail.com`
- **网络带代理，只放行 `api.github.com`，封锁 `github.com` 和 `raw.githubusercontent.com`**
- **`github.com` 被封锁 ⇒ 所有 OAuth 授权端点（`/login/device/code`、`/login/oauth/access_token`）也不可达 ⇒ GCM 无法重新授权、无法补 scope**
- **SSH 公钥未注册到账号**，SSH 通道不可用
- 因此传输**必须走 GitHub REST API**，不可用 git over HTTPS 或 SSH
- GCM 2.9.0 已装，token scope `repo, user, workflow`，**缺 `delete_repo`**
  ⇒ **无法删除仓库，也无法重新授权补 scope**（OAuth 端点不可达）
  ⇒ 清理测试仓库只能用**归档**（`PATCH archived:true`，只需 repo scope，可逆）

### 不可动摇的约束

1. **建仓必须 `auto_init: true`** —— 否则 GitHub 对空仓库禁用 Git Data API
2. **推拉只走 `api.github.com`** —— `github.com` 被代理封锁
3. **解包必须用 `C:\Windows\System32\tar.exe`** —— Git Bash 的 MSYS tar 会把 Windows 路径误解析成主机名
4. **本地保留完整 git 历史**（`git init`/`commit`），传输交给 API
5. **不改写用户已有 origin** —— API 推送天然不涉及 remote
6. **敏感文件默认排除**（.env / .pem / id_rsa 等），界面可勾选纳入
7. **大文件 >100MB 预检跳过** —— GitHub 硬限制
8. **快照 tag `backup-YYYYMMDD-HHmmss`，保留最近 30 个**
9. **仓库列表默认过滤已归档仓库** —— 归档仓库只读，不适合作为备份目标
10. **tar 失败必须同时检查 stderr** —— bsdtar 遇类型冲突时退出码仍是 0，只写 stderr
11. **合并拉取不覆盖 `.git`** —— GitHub tarball 不含版本库，tarball 只含工作树文件

### 产品的真实用途（用户明确说明）

「这个软件是为了方便在远程也可以修改代码用的」—— 即多台电脑协同改同一份代码：
A 电脑改 → 备份到 GitHub → B 电脑合并拉取 → 继续改 → 再备份。

因此**合并拉取必须保证本地 git 仓库不被破坏**（`.git` 天然安全），
且要能看出「拉下来改了什么」（靠 `git status`）。

### 合并拉取的语义（已实测）

| 情况 | tar 行为 |
|---|---|
| 同名文件 | 覆盖 |
| 本地独有文件 | 保留 |
| 本地文件 / 远程目录 | 静默替换（需预警）|
| 本地目录 / 远程文件 | 报错，**但退出码仍 0** |

界面上有两个模式：默认「停止并提示」，可选「合并到已有内容」+ 二次确认弹窗
（列出覆盖清单、保留清单、未提交改动警告、类型冲突警告）。

### 已知的账号级限制

**二级速率限制（secondary rate limit）**：短时间内建仓/推送过多会触发
"temporarily blocked from content creation"，实测持续 10 分钟以上。已踩过一次。
`errors.js` 有 `rate_limited` 分类，`createRepo` 有专门提示文案。
新建仓库失败时应优先怀疑这个，而非权限问题。

### 界面风格

简洁表单式，两个标签页（备份 / 拉取），右下角悬浮日志面板，错误用模态弹窗
（标题 + 可执行建议 + 原始输出）。中文界面。

**软件内必须全中文**（安装包 NSIS 向导保持英文即可）。
应用菜单在 `src/main/menu.js` —— 不设置会显示 Electron 默认英文菜单。
保留英文的技术名词：GitHub / Git / SSH / API / OAuth / PAT / GCM / LFS /
Node.js / Python / .env / .pem / id_rsa / main / `backup-`（快照 tag 前缀）。
原始报错保留英文原文便于排查，前面配中文标题与建议。

### 验证 GUI 的方法

- `Page.captureScreenshot` **只截渲染层，截不到原生菜单栏**
- 验证菜单要用 `scripts/verify-menu.js`（主进程读 `Menu.getApplicationMenu()`）
- PowerShell 工具拦截 `Add-Type` / `System.Drawing`，无法用 UIAutomation 或 .NET 截屏
- 开发版调试端口 9222，打包版 9333

### 打包

```bash
npx electron-builder --win --x64
```
必须先设 `win.signAndEditExecutable=false`（winCodeSign 缓存解压要建 symlink，
非管理员会失败）。产物约 78MB。

### 启动 Electron 的坑

WorkBuddy 环境注入了 `ELECTRON_RUN_AS_NODE=1`，会导致 `ipcMain` undefined。
运行前必须 `unset ELECTRON_RUN_AS_NODE`。

### 验证脚本

| 脚本 | 用途 |
|---|---|
| `npm run smoke` | 52 项完整流程验证（真实账号，**会建仓，可能撞二级限流**）|
| `scripts/ui-e2e.js` | 驱动 Electron 窗口做 UI 端到端（需 `--remote-debugging-port=9222`） |
| `scripts/verify-packaged.js` | 在打包后的 exe 上验证（需 `--remote-debugging-port=9333`） |
| `scripts/probe-api.js` | Git Data API 能力探测 |
| `scripts/inspect-ui.js` | 渲染层状态检查与截图 |
| `scripts/cleanup-test-repos.js` | 清理 `cbt-` 前缀测试仓库（删除优先，失败转归档） |
| `scripts/check-i18n.js` | 界面文案中文化检查（9222 / 9333） |
| `scripts/check-i18n-dynamic.js` | 动态内容（预检/日志/错误弹窗）中文化检查 |
| `scripts/verify-menu.js` | 主进程菜单结构与中文验证 |
| `scripts/test-merge-ui.js` | 合并拉取端到端（含二次确认、.git 保全） |
