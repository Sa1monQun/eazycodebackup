# 代码备份工具 — 规格说明

Windows 桌面应用。把本地代码备份到 GitHub，或从 GitHub 拉取到本地。

## 技术栈

Electron 33 + 原生 JS（无框架），git 走本机 Git for Windows。

## 传输架构（重要）

设计起点：部分企业网络只放行 `api.github.com`、封锁 `github.com`，
而 `github.com` 是 git over HTTPS 的必经主机 —— 此时 git push/pull 直接失效。

因此推拉**完全通过 GitHub REST API 实现**，不依赖 git 协议：

| 操作 | 实现 |
|---|---|
| 推送 | Git Data API：`blob` → `tree` → `commit` → `PATCH ref` |
| 增量 | 比对本地 blob sha 与远程 tree，只上传差异文件 |
| 拉取 | `GET /repos/{owner}/{repo}/tarball/{ref}` + 系统 tar 解包 |

两条腿的分工：
- **本地 git** 只负责维护本地完整历史（`init` / `add` / `commit`），提供还原能力
- **GitHub API** 负责跨网络传输

## 界面语言

**软件内全部中文**。安装包本身（NSIS 向导）保持默认英文，不做汉化。

需要中文的部分：

| 位置 | 实现 |
|---|---|
| 界面文案 | `src/renderer/index.html` + `renderer.js` |
| 应用菜单 | `src/main/menu.js`（不设置会显示默认英文 File/Edit/View） |
| 执行日志 | `backup.js` 的 `step()` 文案 |
| 错误提示 | `errors.js` 的 `title` / `hint`（原始报错保留英文原文便于排查） |
| 预检面板 | `safety.js` 的模板标签与敏感文件标签 |

保留英文的技术名词（正确做法）：GitHub、Git、SSH、API、OAuth、PAT、GCM、LFS、Node.js、Python、Java、Go、Rust、PHP、C#、`.env`、`.pem`、`id_rsa`、`main`、`backup-`（快照 tag 前缀）。

快照 tag 前缀 `backup-` 保持英文：它是技术标识符，会出现在命令行与脚本中，且已有仓库在用。

## 核心流程

### 备份

1. 用户选择本地目录
2. 预检：识别技术栈 → 生成 `.gitignore` 模板；扫描敏感文件与超大文件
3. 解析目标：新建仓库（API，默认私有）或已有仓库
4. 本地 `git init` + `git commit`（保留完整历史）
5. 通过 API 推送：只上传差异文件
6. 打快照 tag `backup-YYYYMMDD-HHmmss`
7. 清理快照：仅保留最近 N 个（默认 30）

### 拉取

1. 用户选择来源仓库（列表或手输 URL）
2. 用户选择目标本地文件夹
3. 选择目标目录非空时的行为：
   - **停止并提示**（默认）：拒绝执行，要求换空目录
   - **合并到已有内容**：走二次确认流程
4. 合并模式下若目标非空，**先预览影响并要求二次确认**（见下）
5. 下载 tarball 并解包到该目录

### 合并到非空目录（远程改代码场景）

用途：在一台电脑上改代码 → 备份到 GitHub → 在另一台电脑上拉取下来继续改。

**合并语义**（tar 默认行为，已实测）：

| 情况 | 行为 |
|---|---|
| 同名文件 | 被远程版本覆盖 |
| 本地独有文件 | 保留 |
| 本地是文件 / 远程是目录 | tar 会删掉文件替换成目录（静默，需预警） |
| 本地是目录 / 远程是文件 | tar 报错，无法合并 |

**关键事实**：GitHub 的 tarball **不含 `.git` 目录**，因此覆盖只影响工作树文件，
本地 git 历史完整保留，`git status` 能正常显示拉下来的改动，可随时回滚。

**二次确认弹窗**展示：
- 目标目录路径、远程来源（仓库 + 分支/tag）、远程文件总数
- 将被覆盖的文件清单（红色计数）
- 保留的本地文件清单（绿色计数）
- 警告区：
  - 本地有未提交改动 → 明确提示会丢失，建议先提交或 stash
  - 存在类型冲突 → 明确提示可能解包失败
  - 说明 `.git` 不会被覆盖 / 目标不是 git 仓库的相应提示

**实现要点**：
- `transport-api.js` 的 `previewMerge()` —— 比对远程文件树与本地目录，算出覆盖/保留/冲突
- `transport-api.js` 的 `inspectLocalWorktree()` —— 检测本地 git 未提交改动数与当前分支
- **tar 退出码恒为 0**（类型冲突时只写 stderr），必须同时检查 stderr 才能判断失败

## 关键约束

| 项 | 规则 |
|---|---|
| 建仓 | 必须 `auto_init: true`，否则 GitHub 对空仓库禁用 Git Data API（409） |
| 嵌套目录 | tree API 直接传完整路径（如 `src/lib/util.js`），GitHub 自动构造嵌套 |
| 删除文件 | tree 条目传 `sha: null` 表示删除 |
| ref 更新 | 用 `PATCH` 而非 `POST`（POST 会报 "Reference already exists"） |
| 非快进 | 传 `parents` 建立父子关系；遇 422 时基于新 head 重试 |
| 推拉通道 | 全部走 `api.github.com` |
| tar 解包 | 必须用 `C:\Windows\System32\tar.exe`（bsdtar），Git Bash 的 MSYS tar 会把 `C:\...` 误解析为主机名 |
| tar 失败判定 | **bsdtar 类型冲突时退出码仍为 0**，必须同时检查 stderr，否则失败会被当成成功 |
| 已有 origin | 绝不改写，API 推送不涉及 remote 概念，本地 origin 保持原样 |
| 快照 tag | `backup-YYYYMMDD-HHmmss`，保留最近 30 个 |
| 大文件 | 提交前预检，超过 100MB 跳过并警告 |
| 敏感文件 | `.env` / `.pem` / 私钥等默认排除，界面可勾选纳入 |
| .gitignore | 按目录内容自动选择 Node/Python/Java/Go/Rust/PHP/C# 模板 |
| 合并到非空目录 | 需用户显式选择 + 二次确认弹窗列出影响清单 |
| **遵守 .gitignore** | 用户排除掉的文件不会被备份（`gitignore.js` 自研解析器，支持 `!` `/` `**` `*` `?` `[...]`） |
| 运行形态 | 纯手动窗口工具，无托盘常驻、无开机自启、无自动备份 |
| 状态 | 无状态，不维护项目列表 |

### .gitignore 支持的语法

`src/main/gitignore.js` 实现了 gitignore 常用规则：

| 语法 | 行为 | 示例 |
|---|---|---|
| `*.log` | 无斜杠 → 匹配任意层级 | 匹配 `a.log` 和 `src/b.log` |
| `/build` | 前导斜杠 → 只匹配根目录 | 不匹配 `sub/build` |
| `dist/` | 尾部斜杠 → 只匹配目录 | 目录下所有内容一并忽略 |
| `!keep.log` | 取反 | 覆盖前面的忽略规则 |
| `**/cache` | 跨目录通配 | 匹配 `cache` 和 `a/b/cache` |
| `*` `?` `[...]` | 字符通配 | `config?.json`、`[abc].txt` |

子目录的 `.gitignore` 也生效（相对该子目录解析）。

> 这条规则是产品级要求：用户在自己的 `.gitignore` 里排除的东西（构建产物、
> 私密文件），备份时也必须排除，否则违背直觉。

## 认证

**Git for Windows 内置的 Git Credential Manager（GCM）**，无需注册 GitHub 开发者应用。

```
git credential fill   # 输入 protocol=https / host=github.com
```

返回 `username` + `password`（OAuth token，`gho_` 前缀）。实测 scope 为 `repo, user, workflow`，覆盖建仓、推送、读取所需全部权限。token 只在内存中短暂存在，落地由 GCM 负责（Windows 凭据管理器）。

## 错误处理

所有 git / API 报错经 `errors.js` 分类，输出「原因 + 可执行的下一步」：

| 分类 | 建议方向 |
|---|---|
| `ssh_not_configured` | 检查 `~/.ssh/config` 与私钥 |
| `network` | 检查网络连通性与代理 |
| `repo_not_found` | 检查仓库名与访问权限 |
| `permission_denied` | 检查仓库权限或 token scope |
| `account_suspended` | 检查 GitHub 账号状态 |
| `large_file` | 跳过的文件清单，建议 Git LFS |
| `conflict` | 手动解决冲突后重试 |
| `directory_not_empty` | 目标目录非空，拒绝覆盖 |
| `dirty_worktree` | 先提交或 stash |
| `nothing_to_commit` | 内容与上次一致 |

## 交付

- Electron 应用，`electron-builder` 打包为 Windows NSIS 安装包
- 同事机器需自行安装 **Git for Windows**（本地 git 操作 + GCM 登录都依赖它）
- 不内置 Git 二进制

## 开发环境（开发时验证过）

- Node 22.22.2 / Electron 33.4.11
- git 2.55.0.windows.3，GCM 2.9.0
- GCM token 前缀 `gho_`，scope `repo, user, workflow`，`/user` 校验通过
- token 缺 `delete_repo` scope，测试仓库无法自动删除

> 开发该工具时所在机器的网络环境只放行 `api.github.com`、封锁 `github.com`，
> 因此传输层完全基于 REST API 实现。这一设计同时也让工具能工作在
> 屏蔽了 git 协议主机的企业网络下。

## 已知限制

- 推送走 API，每次备份会消耗 API 配额；超大仓库（数千文件）首次推送较慢
- 拉取得到的是文件快照，不含 `.git` 目录，无法在本地直接 `git log`
- 删除远程仓库需 `delete_repo` scope，当前 token 不具备
