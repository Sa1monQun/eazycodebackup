'use strict';

const fs = require('fs');
const path = require('path');

const MAX_FILE_SIZE = 100 * 1024 * 1024; // GitHub 单文件硬限制 100MB

/**
 * 敏感文件模式。命中则默认排除，但用户可在界面上勾选纳入。
 * 刻意保守：宁可多排除一些，也不泄露密钥。
 */
const SENSITIVE_PATTERNS = [
  { pattern: /^\.env(\..+)?$/i, label: '.env 环境变量文件', match: (name) => /^\.env(\..+)?$/i.test(name) },
  { pattern: /^\.env$/i, label: '.env', match: (name) => name === '.env' },
  { pattern: /\.(pem|key|p12|pfx|keystore|jks)$/i, label: '密钥/证书文件', match: (name) => /\.(pem|key|p12|pfx|keystore|jks)$/i.test(name) },
  { pattern: /^id_(rsa|dsa|ecdsa|ed25519)$/i, label: 'SSH 私钥', match: (name) => /^id_(rsa|dsa|ecdsa|ed25519)$/i.test(name) },
  { pattern: /^\.npmrc$/i, label: '.npmrc 含 token', match: (name) => name === '.npmrc' },
  { pattern: /^\.netrc$/i, label: '.netrc 含凭据', match: (name) => name === '.netrc' },
  { pattern: /^\.pgpass$/i, label: '.pgpass 含数据库密码', match: (name) => name === '.pgpass' },
  { pattern: /\.secrets?\./i, label: 'secrets 文件', match: (name) => /\.secrets?\./i.test(name) },
  { pattern: /^credentials\.json$/i, label: 'credentials.json', match: (name) => name === 'credentials.json' },
  { pattern: /^service-account.*\.json$/i, label: 'service account 密钥', match: (name) => /^service-account.*\.json$/i.test(name) }
];

/**
 * 各类技术栈的 .gitignore 模板。
 */
const TEMPLATES = {
  node: {
    label: 'Node.js',
    detect: (files) => files.has('package.json'),
    content: `# 依赖
node_modules/
.pnp
.pnp.js

# 构建产物
dist/
build/
out/
.next/
.nuxt/
.output/
*.tsbuildinfo

# 缓存
.npm/
.yarn/cache
.yarn/install-state.gz
.eslintcache
.cache/

# 环境变量
.env
.env.local
.env.*.local

# 日志
logs/
*.log
npm-debug.log*
yarn-debug.log*
yarn-error.log*

# 编辑器与系统
.idea/
.vscode/
.DS_Store
Thumbs.db
`
  },
  python: {
    label: 'Python',
    detect: (files) => files.has('requirements.txt') || files.has('pyproject.toml') ||
                        files.has('setup.py') || files.has('Pipfile') || files.has('setup.cfg'),
    content: `# 字节码
__pycache__/
*.py[cod]
*$py.class
*.so

# 虚拟环境
.venv/
venv/
env/
ENV/

# 打包
build/
dist/
*.egg-info/
.eggs/

# 测试与缓存
.pytest_cache/
.coverage
htmlcov/
.tox/
.mypy_cache/
.ruff_cache/

# 环境变量
.env
.env.local

# 数据库
*.db
*.sqlite3

# 编辑器与系统
.idea/
.vscode/
.DS_Store
Thumbs.db
`
  },
  java: {
    label: 'Java',
    detect: (files) => files.has('pom.xml') || files.has('build.gradle') ||
                        files.has('build.gradle.kts') || files.has('settings.gradle'),
    content: `# 构建产物
target/
build/
out/
bin/
*.class
*.jar
*.war

# IDE
.idea/
*.iml
*.ipr
*.iws
.vscode/
.settings/
.classpath
.project

# 日志
logs/
*.log

# 环境变量
.env
.env.local

# 系统
.DS_Store
Thumbs.db
`
  },
  go: {
    label: 'Go',
    detect: (files) => files.has('go.mod') || files.has('go.sum'),
    content: `# 编译产物
*.exe
*.exe~
*.dll
*.so
*.dylib
/bin/

# 依赖目录
vendor/

# 环境变量
.env
.env.local

# 测试
coverage.out
*.test

# 系统
.DS_Store
Thumbs.db
`
  },
  rust: {
    label: 'Rust',
    detect: (files) => files.has('Cargo.toml') || files.has('Cargo.lock'),
    content: `# 构建产物
/target/
**/*.rs.bk

# 环境变量
.env
.env.local

# 系统
.DS_Store
Thumbs.db
`
  },
  php: {
    label: 'PHP',
    detect: (files) => files.has('composer.json') || files.has('artisan'),
    content: `/vendor/
node_modules/
composer.phar

# 环境变量
.env
.env.local
.phpunit.result.cache

# 系统
.DS_Store
Thumbs.db
`
  },
  csharp: {
    label: 'C#',
    detect: (files) => files.has('*.csproj') || files.has('*.sln'),
    content: `[Bb]in/
[Oo]bj/
[Ll]og/
[Ll]ogs/
*.user
*.suo
*.userprefs

# 环境变量
.env
.env.local

# IDE
.vs/
.idea/
.DS_Store
Thumbs.db
`
  },
  generic: {
    label: '通用',
    detect: () => true,
    content: `# 环境变量
.env
.env.local

# 依赖目录
node_modules/
vendor/

# 构建产物
build/
dist/
out/
target/
bin/
obj/

# 日志
logs/
*.log

# 编辑器与系统
.idea/
.vscode/
.DS_Store
Thumbs.db
$RECYCLE.BIN/
`
  }
};

/**
 * 读取目录顶层文件/目录名（不递归）。
 */
function readTopLevel(dir) {
  const names = new Set();
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const e of entries) {
    names.add(e.name);
    // csharp 模板需要匹配 *.csproj / *.sln
    if (/\.(csproj|sln)$/i.test(e.name)) {
      names.add(e.name);
    }
  }
  return names;
}

/**
 * 根据目录内容选出最合适的 .gitignore 模板。
 * @returns {{template:string, label:string, content:string}}
 */
function detectTemplate(dir) {
  const files = readTopLevel(dir);
  // 按 specificity 排序：越具体的模板越优先
  const order = ['node', 'python', 'java', 'go', 'rust', 'php', 'csharp'];
  for (const key of order) {
    const t = TEMPLATES[key];
    if (t.detect(files)) {
      return { template: key, label: t.label, content: t.content };
    }
  }
  return { template: 'generic', label: TEMPLATES.generic.label, content: TEMPLATES.generic.content };
}

/**
 * 判断文件名是否敏感。
 */
function isSensitive(name) {
  const lower = name.toLowerCase();
  for (const p of SENSITIVE_PATTERNS) {
    if (p.match(lower)) return p.label;
  }
  return null;
}

/**
 * 递归扫描目录，找出敏感文件与超大文件。
 *
 * @param {string} dir
 * @param {object} opts
 *   - includeSensitive: 用户显式勾选纳入的敏感文件名（小写），这些不再报告
 * @param {number} maxSize
 * @returns {{sensitive:Array, large:Array, scanned:number, skippedDirs:string[]}}
 */
function scanDirectory(dir, opts = {}) {
  const includeSensitive = new Set((opts.includeSensitive || []).map((s) => s.toLowerCase()));
  const maxSize = opts.maxSize || MAX_FILE_SIZE;
  const sensitive = [];
  const large = [];
  const skippedDirs = [];
  let scanned = 0;

  const skipDirs = new Set([
    '.git', 'node_modules', '.venv', 'venv', 'dist', 'build', 'out', 'target',
    '__pycache__', '.idea', '.vscode', '.next', '.nuxt', '.gradle', 'vendor'
  ]);

  function walk(current, depth) {
    if (depth > 12) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) {
          skippedDirs.push(rel);
          continue;
        }
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      scanned++;

      const label = isSensitive(entry.name);
      if (label && !includeSensitive.has(entry.name.toLowerCase()) &&
          !includeSensitive.has(rel.toLowerCase())) {
        sensitive.push({ path: rel, name: entry.name, label });
      }

      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        continue;
      }
      if (size > maxSize) {
        large.push({ path: rel, name: entry.name, size, sizeMB: Math.round(size / 1024 / 1024) });
      }
    }
  }

  walk(dir, 0);

  // 大文件优先暴露（更致命），敏感文件次之
  large.sort((a, b) => b.size - a.size);
  sensitive.sort((a, b) => a.path.localeCompare(b.path));

  return { sensitive, large, scanned, skippedDirs: [...new Set(skippedDirs)] };
}

/**
 * 写入 .gitignore。若已存在则不覆盖，返回 { written:false, reason }。
 */
function writeGitignore(dir, content) {
  const target = path.join(dir, '.gitignore');
  if (fs.existsSync(target)) {
    return { written: false, reason: '目录已有 .gitignore，未覆盖' };
  }
  fs.writeFileSync(target, content, 'utf8');
  return { written: true };
}

/**
 * 生成完整的预检报告，供界面展示。
 */
function preflight(dir, opts = {}) {
  const template = detectTemplate(dir);
  const scan = scanDirectory(dir, opts);
  return {
    template,
    sensitive: scan.sensitive,
    large: scan.large,
    scanned: scan.scanned,
    skippedDirs: scan.skippedDirs,
    gitignore: path.join(dir, '.gitignore'),
    gitignoreExists: fs.existsSync(path.join(dir, '.gitignore'))
  };
}

module.exports = {
  MAX_FILE_SIZE,
  SENSITIVE_PATTERNS,
  TEMPLATES,
  detectTemplate,
  isSensitive,
  scanDirectory,
  writeGitignore,
  preflight
};
