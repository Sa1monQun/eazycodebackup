'use strict';

const { Menu, shell, dialog, app } = require('electron');

/**
 * 应用菜单（中文）。
 *
 * 不设置的话 Electron 会显示默认英文菜单栏（File / Edit / View / Window / Help）。
 */
function buildMenu(mainWindow) {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '选择备份目录…',
          accelerator: 'CmdOrCtrl+O',
          click: () => send(mainWindow, 'menu:pickBackupDir')
        },
        {
          label: '选择拉取目录…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => send(mainWindow, 'menu:pickPullDir')
        },
        { type: 'separator' },
        {
          label: '刷新仓库列表',
          accelerator: 'F5',
          click: () => send(mainWindow, 'menu:refreshRepos')
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: 'CmdOrCtrl+Q',
          click: () => app.quit()
        }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        {
          label: '放大',
          role: 'zoomIn',
          accelerator: 'CmdOrCtrl+Plus'
        },
        { label: '缩小', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' },
        { type: 'separator' },
        {
          label: '全屏',
          role: 'togglefullscreen'
        },
        {
          label: '开发者工具',
          accelerator: 'F12',
          click: () => {
            if (mainWindow) mainWindow.webContents.toggleDevTools();
          }
        }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '打开 GitHub 主页',
          click: () => shell.openExternal('https://github.com/Sa1monQun')
        },
        {
          label: '关于代码备份工具',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: '关于',
              message: '代码备份工具',
              detail:
                `版本 ${app.getVersion()}\n\n` +
                '把本地代码备份到 GitHub，或从 GitHub 拉取到本地。\n\n' +
                '传输通过 GitHub REST API 完成，兼容仅放行 api.github.com 的网络环境。',
              buttons: ['确定']
            });
          }
        }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** 向渲染进程发菜单命令 */
function send(win, channel) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel);
  }
}

module.exports = { buildMenu };
