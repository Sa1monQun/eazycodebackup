<div align="center">

# 代码备份工具 · EazyCodeBackup

**把本地代码备份到 GitHub，也能从 GitHub 拉回来继续改。**

一个 Windows 桌面工具，专为「在多台电脑上协同改同一份代码」而做。

[![Release](https://img.shields.io/github/release/Sa1monQun/eazycodebackup?label=下载)](https://github.com/Sa1monQun/eazycodebackup/releases)
[![License](https://img.shields.io/github/license/Sa1monQun/eazycodebackup)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows-blue)]()
[![Electron](https://img.shields.io/badge/Electron-33.4-blue)]()
[![Node](https://img.shields.io/badge/Node-22-green)]()

</div>

---

## 这是做什么的

你有一台笔记本和一台台式机，想在两边都改同一份代码。

传统做法是配 SSH、写脚本、处理各种冲突。这个工具把它变成点几下按钮：

```
电脑 A 改代码  ──备份──▶  GitHub  ──拉取──▶  电脑 B 继续改  ──备份──▶  GitHub
```

**不需要注册 GitHub 开发者应用，不需要手动粘贴 token，不需要配 SSH 密钥。**
装好 Git for Windows 就能用。

## 特性

| | |
|---|---|
| **零配置登录** | 复用 Git for Windows 内置的 Git Credential Manager，不注册 OAuth 应用 |
| **智能 .gitignore** | 自动识别 Node / Python / Java / Go / Rust / PHP / C# 项目并生成对应模板 |
| **尊重你的 .gitignore** | 你排除掉的文件不会被备份，支持 `!` `/` `**` `*` `?` `[...]` 等语法 |
| **敏感文件保护** | `.env`、`*.pem`、`id_rsa`、`.npmrc` 等默认不上传，可逐一勾选纳入 |
| **大文件拦截** | 超过 100MB 的文件提交前识别并跳过，明确列出（GitHub 硬限制） |
| **时间戳快照** | 每次备份打一个 `backup-YYYYMMDD-HHmmss` 标签，默认保留最近 30 个 |
| **合并拉取** | 可拉取到已有目录，覆盖前弹出确认框列出完整影响清单 |
| **不破坏 git 历史** | 拉取只覆盖工作树文件，`.git` 完好，`git status` 正常显示改动 |
| **错误可执行** | 每条报错都给出「原因 + 下一步该做什么」，而不是原始堆栈 |
| **全中文界面** | 界面、菜单、日志、错误提示全中文 |
| **纯手动** | 无托盘常驻、无开机自启、无自动备份 —— 不打扰你 |

## 截图

> 界面预览（备份 / 拉取 / 合并确认）

## 下载

前往 **[Releases 页面](https://github.com/Sa1monQun/eazycodebackup/releases)** 下载最新安装包。

或直接下载：[`CodeBackupTool-1.0.0-setup.exe`](https://github.com/Sa1monQun/eazycodebackup/releases/latest)

**前置条件**：需自行安装 [Git for Windows](https://gitforwindows.org/)（承担本地 git 操作与 GitHub 登录两项职责）。

## 使用

### 备份到 GitHub

1. 选择本地项目目录
2. 工具自动识别技术栈生成 `.gitignore`，同时扫描敏感文件与超大文件
3. 选择目标：**新建仓库**（默认私有）或**已有仓库**
4. 点击「开始备份」

每次备份会创建提交并打一个时间戳快照标签，任意快照都可用于还原历史版本。

### 从 GitHub 拉取

1. 选择来源仓库（列表选择或粘贴 `owner/repo`）
2. 选择目标本地文件夹
3. 目标目录非空时，二选一：
   - **停止并提示**（默认）—— 拒绝执行，绝不覆盖已有数据
   - **合并到已有内容** —— 覆盖同名文件，操作前弹出确认框
4. 点击「开始拉取」

### 合并确认框会告诉你什么

```
目标目录 C:\...\my-project 已有内容。远程版本来自 owner/repo（main），共 128 个文件。

⚠ 本地是 git 仓库且有 3 个未提交的改动，这些改动会被远程版本覆盖后丢失。建议先提交或 stash。
⚠ 本地 .git 目录不会被覆盖（GitHub 的压缩包不含版本库），覆盖后可用 git status 查看差异。

将被覆盖的文件 [12]        保留的本地文件 [5]
  src/app.js                 notes.md
  src/main.js                .env.local
  ...                        ...
```

## 安全设计

- **敏感文件默认排除**：`.env`、`*.pem`、`*.key`、`id_rsa`、`.npmrc`、`.netrc`、`.pgpass` 等，界面上可逐一确认是否纳入
- **大文件预检**：超过 100MB 提交前拦截，明确列出被跳过的文件
- **不改写现有仓库配置**：不触碰你已有的 `origin` 和远程地址
- **凭据不由程序保管**：token 存在系统凭据管理器，程序只在内存中短暂使用
- **覆盖前必确认**：合并拉取强制二次确认，且列出完整文件清单
- **失败不会伪装成功**：解包异常时检测 stderr 并如实报错

## 网络兼容性

推拉全部通过 `api.github.com` 完成（Git Data API + tarball 下载），**不依赖 `github.com` 主机的 git 协议**。在只放行 API 域名、封锁 `github.com` 的企业网络下同样可用。

## 从源码构建

```bash
git clone https://github.com/Sa1monQun/eazycodebackup.git
cd eazycodebackup
npm install
npm start          # 开发模式
npm run dist       # 打包到 dist/
```

打包需要 `win.signAndEditExecutable=false`（见 `package.json`），原因见 [SPEC.md](SPEC.md#打包)。

## 项目结构

```
src/
├── main/                     主进程
│   ├── main.js                Electron 入口与 IPC
│   ├── preload.js             渲染进程桥接
│   ├── menu.js                中文应用菜单
│   ├── backup.js              备份 / 拉取流程编排
│   ├── git.js                 git 命令封装
│   ├── gitignore.js           .gitignore 规则解析
│   ├── github.js              GitHub API 客户端 + 凭据获取
│   ├── transport-api.js       Git Data API 传输层
│   ├── transport-push.js      增量推送（blob → tree → commit）
│   ├── safety.js              .gitignore 模板 / 敏感文件 / 大文件预检
│   └── errors.js              错误分类与可执行建议
└── renderer/                 界面
    ├── index.html
    ├── renderer.js
    └── styles.css

scripts/                      验证脚本（见 SPEC.md）
SPEC.md                       完整设计说明与踩坑记录
```

## 常见问题

**Q: 需要注册 GitHub 开发者应用吗？**
不需要。工具读取 Git for Windows 内置的 Git Credential Manager 已缓存的凭据。

**Q: 拉取到已有目录会破坏我的 git 仓库吗？**
不会。GitHub 的 tarball 不含版本库，解包只覆盖工作树文件，`.git` 完整保留。

**Q: 拉取下来的东西怎么和我的本地改动区分？**
用 `git status` 和 `git diff` —— 拉取会被识别为工作区修改，随时可回滚。

**Q: 支持哪些语言/框架？**
`.gitignore` 模板覆盖 Node、Python、Java、Go、Rust、PHP、C#，其他项目用通用模板。

## 许可

MIT
