'use strict';

/**
 * 在 Electron 主进程中验证应用菜单是否生效并为中文。
 * 用法：electron scripts/verify-menu.js
 */

const { app, Menu } = require('electron');
const path = require('path');

app.whenReady().then(() => {
  const { buildMenu } = require(path.join(__dirname, '..', 'src', 'main', 'menu.js'));
  buildMenu(null);

  const menu = Menu.getApplicationMenu();
  if (!menu) {
    console.log('FAIL 未设置应用菜单');
    app.exit(1);
    return;
  }

  let ok = true;
  const allLabels = [];

  function walk(items, depth) {
    console.log('  ' + '  '.repeat(depth) + '┌ ' + items.length + ' 项');
    items.forEach((it, i) => {
      const indent = '  '.repeat(depth + 1);
      if (it.type === 'separator') {
        console.log(indent + '├ ────────');
        return;
      }
      console.log(indent + '├ ' + it.label + (it.accelerator ? '   [' + it.accelerator + ']' : ''));
      allLabels.push(it.label);
      if (it.submenu && it.submenu.items) {
        walk(it.submenu.items, depth + 1);
      }
    });
  }

  console.log('=== 应用菜单结构 ===');
  walk(menu.items, 0);

  console.log('\n=== 检查 ===');
  const ALLOWED = ['GitHub', 'SSH', 'API', 'OAuth', 'PAT', 'Git LFS', 'Git'];
  const english = allLabels.filter(
    (l) => /^[A-Za-z]/.test(l) && !ALLOWED.some((k) => l.includes(k))
  );
  console.log('  菜单项总数: ' + allLabels.length);
  console.log('  纯英文项: ' + (english.length ? english.join(' | ') : '(无)'));

  if (english.length === 0) {
    console.log('\n  PASS 菜单全部中文化');
    app.exit(0);
  } else {
    console.log('\n  FAIL 仍有英文菜单项');
    app.exit(1);
  }
});
