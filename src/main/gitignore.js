'use strict';

/**
 * .gitignore 规则解析与匹配。
 *
 * 备份工具必须尊重用户自己写的 .gitignore —— 否则用户排除掉的构建产物、
 * 私密文件仍然会被上传，违背直觉。
 *
 * 支持 gitignore 常用语法：
 *   - 空行、# 注释
 *   - ! 取反
 *   - / 锚定到根目录
 *   - 尾部 / 只匹配目录
 *   - ** 跨目录通配
 *   - * ? 字符通配
 */

const fs = require('fs');
const path = require('path');

/**
 * 解析 .gitignore 内容为规则列表。
 * @returns {Array<{negate:boolean, dirOnly:boolean, anchored:boolean, regex:RegExp, source:string}>}
 */
function parseRules(content) {
  const rules = [];
  const lines = String(content || '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (line.trimStart().startsWith('#')) continue;

    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    }
    // 去掉转义的 # 和 !
    line = line.replace(/\\([#!])/g, '$1');
    if (!line.trim()) continue;

    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;

    // 前导 / 表示锚定到 .gitignore 所在目录，保留该信息交给 globToRegExp
    const rooted = line.startsWith('/');
    const pattern = rooted ? line.slice(1) : line;
    if (!pattern) continue;

    const anchored = rooted || pattern.includes('/');

    rules.push({
      negate,
      dirOnly,
      anchored,
      regex: globToRegExp(pattern, rooted),
      source: rawLine.trim()
    });
  }

  return rules;
}

/**
 * gitignore glob 转正则。
 *
 * 关键规则：模式中不含斜杠时，匹配任意层级（git 行为）。
 *   "*.log"     匹配 debug.log 和 src/app.log
 *   "/build"    只匹配根目录的 build
 *
 * @param {string} pattern 已去掉尾部 / 的模式
 * @param {boolean} rooted 是否原本以 / 开头（锚定到根目录）
 */
function globToRegExp(pattern, rooted = false) {
  let re = '';
  const p = pattern;
  const hasSlash = p.includes('/');

  for (let i = 0; i < p.length; i++) {
    const c = p[i];

    if (c === '*') {
      if (p[i + 1] === '*') {
        // ** 跨目录
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
      continue;
    }

    if (c === '?') {
      re += '[^/]';
      continue;
    }

    if (c === '[') {
      const close = p.indexOf(']', i + 1);
      if (close > i) {
        let cls = p.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += '[' + cls + ']';
        i = close;
        continue;
      }
    }

    // 正则元字符转义
    re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }

  // 无斜杠且未锚定根目录的模式可匹配任意层级：前面加 (?:.*/)? 表示可选目录前缀
  const prefix = (hasSlash || rooted) ? '' : '(?:.*/)?';
  // 结尾允许匹配该路径下的所有内容（目录规则命中后其内文件也算）
  return new RegExp('^' + prefix + re + '(?:/.*)?$');
}

/**
 * 判断单个相对路径是否被忽略。
 *
 * @param {string} relPath 相对路径（POSIX 分隔符）
 * @param {boolean} isDir 是否为目录
 * @param {Array} rules 规则列表
 * @returns {boolean}
 */
function isIgnored(relPath, isDir, rules) {
  let ignored = false;

  for (const rule of rules) {
    if (rule.dirOnly && !isDir) {
      // 目录规则也可能匹配目录下的文件
      if (!rule.regex.test(relPath)) continue;
    } else if (!rule.regex.test(relPath)) {
      continue;
    }

    // 目录规则命中后，其下所有内容也算忽略
    ignored = !rule.negate;
  }

  return ignored;
}

/**
 * 从项目根目录加载 .gitignore（含嵌套子目录的 .gitignore）。
 * @returns {{rules:Array, extraFiles:Set<string>}}
 */
function loadIgnoreRules(dir) {
  const rules = [];
  const extraFiles = new Set();

  // 收集所有 .gitignore（根目录 + 各级子目录）
  const gitignorePaths = [];
  function findIgnores(current, depth) {
    if (depth > 6) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        findIgnores(path.join(current, e.name), depth + 1);
      } else if (e.isFile() && e.name === '.gitignore') {
        gitignorePaths.push(path.join(current, e.name));
      }
    }
  }
  findIgnores(dir, 0);

  // 根目录优先，子目录的规则后加载（git 的实际行为是子目录优先）
  gitignorePaths.sort((a, b) => {
    const da = a.split(path.sep).length;
    const db = b.split(path.sep).length;
    if (da !== db) return db - da; // 深的先
    return a.localeCompare(b);
  });

  for (const gp of gitignorePaths) {
    let content = '';
    try {
      content = fs.readFileSync(gp, 'utf8');
    } catch {
      continue;
    }
    const base = path.dirname(gp);
    const sub = parseRules(content).map((r) => {
      if (base === dir) return r;
      // 子目录的 .gitignore：非锚定规则相对子目录解析
      const prefix = path.relative(dir, base).replace(/\\/g, '/') + '/';
      return {
        ...r,
        regex: r.anchored
          ? new RegExp('^' + prefix + r.regex.source.slice(1))
          : r.regex,
        source: r.source + '  (' + prefix + ')'
      };
    });
    rules.push(...sub);
  }

  return { rules, extraFiles };
}

module.exports = { parseRules, isIgnored, loadIgnoreRules, globToRegExp };
