'use strict';

/** 校验 menu.js 中的菜单标签是否全部中文化 */

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'menu.js'), 'utf8');

const labels = Array.from(src.matchAll(/label:\s*'([^']+)'/g)).map((m) => m[1]);
const accels = Array.from(src.matchAll(/accelerator:\s*'([^']+)'/g)).map((m) => m[1]);
const roles = Array.from(src.matchAll(/role:\s*'([^']+)'/g)).map((m) => m[1]);

console.log('=== 菜单标签 (' + labels.length + ') ===');
labels.forEach((l) => console.log('  ' + l));

console.log('\n=== 快捷键 (' + accels.length + ') ===');
accels.forEach((a) => console.log('  ' + a));

console.log('\n=== 系统角色 (' + roles.length + ') ===');
console.log('  ' + roles.join(', '));
console.log('  说明：role 由 Electron 按系统语言渲染，中文系统下显示为中文');

// 允许的英文专有名词
const ALLOWED = ['GitHub', 'SSH', 'API', 'OAuth', 'PAT', 'Git LFS', 'Git'];

const english = labels.filter(
  (l) => /^[A-Za-z]/.test(l) && !ALLOWED.some((k) => l.includes(k))
);

console.log('\n=== 结果 ===');
if (english.length === 0) {
  console.log('  菜单标签全部中文化');
  process.exit(0);
} else {
  console.log('  仍有英文标签: ' + english.join(' | '));
  process.exit(1);
}
