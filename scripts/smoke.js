'use strict';

/**
 * 冒烟验证：真实 GitHub 账号跑完整流程（Git Data API 传输）。
 *
 * 流程：建仓 → 备份 → 校验远程内容 → 二次备份(增量) → 快照 tag → 拉取 → 校验 → 清理
 * 覆盖错误分支：非空目录拒绝、大文件预检、敏感文件排除。
 *
 * 用法：node scripts/smoke.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const github = require('../src/main/github');
const git = require('../src/main/git');
const safety = require('../src/main/safety');
const backup = require('../src/main/backup');
const transport = require('../src/main/transport-api');

let pass = 0;
let fail = 0;
const createdRepos = [];

function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

(async () => {
  const testRoot = path.join(os.tmpdir(), 'cbt-smoke-' + Date.now());
  const testRepoName = `cbt-smoke-${Date.now().toString(36)}`;

  section('环境检查');
  const gitOk = await git.isGitAvailable();
  check('git 可用', gitOk);
  if (!gitOk) process.exit(1);

  const tokenRes = await github.getToken();
  check('GCM 取到 token', tokenRes.ok, tokenRes.error);
  if (!tokenRes.ok) process.exit(1);

  const me = await github.whoami(tokenRes.token);
  check(`账号识别 ${me.login}`, me.ok, me.error);
  if (!me.ok) process.exit(1);

  const token = tokenRes.token;

  try {
    // ---------- 准备测试目录 ----------
    section('准备测试目录');
    const srcDir = path.join(testRoot, 'my-project');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'smoke' }, null, 2));
    fs.writeFileSync(path.join(srcDir, 'index.js'), "console.log('hello');\n");
    fs.writeFileSync(path.join(srcDir, 'README.md'), '# smoke test\n');
    fs.mkdirSync(path.join(srcDir, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'src', 'lib', 'util.js'), 'export const a = 1;\n');
    fs.mkdirSync(path.join(srcDir, 'node_modules', 'junk'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'node_modules', 'junk', 'a.js'), 'x');
    fs.writeFileSync(path.join(srcDir, '.env'), 'SECRET=should_not_be_pushed\n');
    fs.writeFileSync(path.join(srcDir, 'id_rsa'), 'FAKE_PRIVATE_KEY\n');
    check('测试目录已创建', fs.existsSync(srcDir));

    // ---------- 安全预检 ----------
    section('安全预检');
    const report = safety.preflight(srcDir);
    check('识别为 Node.js 模板', report.template.label === 'Node.js', report.template.label);
    const sensPaths = report.sensitive.map((s) => s.path);
    check('检出 .env', sensPaths.includes('.env'), sensPaths.join(','));
    check('检出 id_rsa', sensPaths.includes('id_rsa'), sensPaths.join(','));
    check('node_modules 被跳过', report.skippedDirs.includes('node_modules'), report.skippedDirs.join(','));

    // ---------- 建仓 ----------
    section('创建测试仓库');
    const created = await github.createRepo(token, {
      name: testRepoName,
      description: 'smoke test temporary repo',
      private: true
    });
    check('建仓成功', created.ok, created.error);
    if (!created.ok) throw new Error('建仓失败，无法继续');
    createdRepos.push(created.repo.fullName);
    check('默认为私有', created.repo.private === true);
    check('默认分支 main', created.repo.defaultBranch === 'main', created.repo.defaultBranch);

    const owner = created.repo.owner;
    const repoName = created.repo.name;

    // ---------- 备份 ----------
    section('首次备份');
    const b1 = await backup.backup({
      dir: srcDir,
      target: { mode: 'existing', repoFullName: created.repo.fullName },
      token,
      writeGitignore: true
    });
    check('备份成功', b1.ok, b1.ok ? '' : JSON.stringify(b1.error));
    if (!b1.ok) throw new Error('备份失败，无法继续');
    console.log('        日志: ' + b1.log.join(' | '));
    check('生成了 .gitignore', fs.existsSync(path.join(srcDir, '.gitignore')));
    check('快照 tag 已创建', !!b1.tag && b1.tag.startsWith('backup-'), b1.tag);
    check('本地已初始化 git 仓库', fs.existsSync(path.join(srcDir, '.git')));
    check('本地保留了提交历史',
      fs.existsSync(path.join(srcDir, '.git', 'refs', 'heads', 'main')) ||
      fs.existsSync(path.join(srcDir, '.git', 'HEAD')));

    // ---------- 验证远程内容 ----------
    section('验证远程文件树');
    const treeRes = await transport.listRemoteTree(token, owner, repoName, 'main');
    const remotePaths = treeRes.map((n) => n.path);
    check('远程有 index.js', remotePaths.includes('index.js'), remotePaths.join(','));
    check('远程有 README.md', remotePaths.includes('README.md'));
    check('远程有 .gitignore', remotePaths.includes('.gitignore'));
    check('远程有嵌套文件 src/lib/util.js', remotePaths.includes('src/lib/util.js'), remotePaths.join(','));
    check('远程无 .env', !remotePaths.includes('.env'), remotePaths.join(','));
    check('远程无 id_rsa', !remotePaths.includes('id_rsa'), remotePaths.join(','));
    check('远程无 node_modules', !remotePaths.some((p) => p.startsWith('node_modules')), remotePaths.join(','));

    // ---------- 验证快照 tag ----------
    section('验证快照 tag');
    const tags1 = await transport.listTags(token, owner, repoName);
    check('远程存在 backup- 快照', tags1.some((t) => t.startsWith('backup-')), tags1.join(','));
    check('快照数量为 1', tags1.filter((t) => t.startsWith('backup-')).length === 1, tags1.join(','));

    // ---------- 二次备份（增量） ----------
    section('二次备份（增量提交）');
    fs.writeFileSync(path.join(srcDir, 'index.js'), "console.log('hello v2');\n");
    fs.writeFileSync(path.join(srcDir, 'src', 'lib', 'new.js'), 'export const b = 2;\n');
    const b2 = await backup.backup({
      dir: srcDir,
      target: { mode: 'existing', repoFullName: created.repo.fullName },
      token
    });
    check('二次备份成功', b2.ok, b2.ok ? '' : JSON.stringify(b2.error));
    if (b2.ok) {
      console.log('        日志: ' + b2.log.join(' | '));
      check('检测到变更文件', b2.changed === 2, String(b2.changed));
      check('生成了新快照', b2.tag && b2.tag !== b1.tag, `${b1.tag} vs ${b2.tag}`);
    }

    section('二次备份后远程状态');
    const tree2 = (await transport.listRemoteTree(token, owner, repoName, 'main')).map((n) => n.path);
    check('远程 index.js 已更新', tree2.includes('index.js'));
    check('远程新增 src/lib/new.js', tree2.includes('src/lib/new.js'), tree2.join(','));
    const tags2 = await transport.listTags(token, owner, repoName);
    check('快照数量为 2', tags2.filter((t) => t.startsWith('backup-')).length === 2, tags2.join(','));

    // ---------- 文件内容一致性 ----------
    section('验证文件内容一致');
    const contentRes = await github.api(token, 'GET', `/repos/${owner}/${repoName}/contents/index.js`);
    const remoteContent = contentRes.data && contentRes.data.content
      ? Buffer.from(contentRes.data.content, 'base64').toString() : '';
    check('远程 index.js 内容为 v2', remoteContent.includes('v2'), remoteContent.slice(0, 80));

    // ---------- origin 未被污染 ----------
    section('验证本地 origin 未被改动');
    const remotes = await git.listRemotes(srcDir);
    check('无残留临时 remote', !remotes.includes(git.TEMP_REMOTE), remotes.join(','));
    check('未创建 origin', !remotes.includes('origin'), remotes.join(','));

    // ---------- 非空目录拒绝 ----------
    section('错误分支：非空目标目录');
    const busyDir = path.join(testRoot, 'busy');
    fs.mkdirSync(busyDir, { recursive: true });
    fs.writeFileSync(path.join(busyDir, 'existing.txt'), 'do not overwrite');
    const p1 = await backup.pull({
      repoFullName: created.repo.fullName,
      targetDir: busyDir,
      token
    });
    check('非空目录被拒绝', p1.ok === false);
    check('拒绝原因为 directory_not_empty',
      p1.ok === false && p1.error.category === 'directory_not_empty',
      p1.ok ? '' : p1.error.category);
    check('原文件未被删除', fs.existsSync(path.join(busyDir, 'existing.txt')));

    // ---------- 拉取 ----------
    section('拉取到本地');
    const cloneDir = path.join(testRoot, 'cloned');
    const p2 = await backup.pull({
      repoFullName: created.repo.fullName,
      targetDir: cloneDir,
      token
    });
    check('拉取成功', p2.ok, p2.ok ? '' : JSON.stringify(p2.error));
    if (p2.ok) {
      console.log('        日志: ' + p2.log.join(' | '));
      check('拉取出 index.js', fs.existsSync(path.join(cloneDir, 'index.js')));
      check('拉取出 .gitignore', fs.existsSync(path.join(cloneDir, '.gitignore')));
      check('拉取出 README.md', fs.existsSync(path.join(cloneDir, 'README.md')));
      check('拉取出嵌套文件', fs.existsSync(path.join(cloneDir, 'src', 'lib', 'util.js')));
      check('拉取内容为 v2', fs.existsSync(path.join(cloneDir, 'index.js')) &&
        fs.readFileSync(path.join(cloneDir, 'index.js'), 'utf8').includes('v2'));
      check('拉取不含 .env', !fs.existsSync(path.join(cloneDir, '.env')));
      check('拉取不含 id_rsa', !fs.existsSync(path.join(cloneDir, 'id_rsa')));
    }

    // ---------- 拉取指定快照 ----------
    section('拉取指定快照');
    const snapDir = path.join(testRoot, 'from-snapshot');
    const p3 = await backup.pull({
      repoFullName: created.repo.fullName,
      targetDir: snapDir,
      token,
      ref: b1.tag
    });
    check('拉取快照成功', p3.ok, p3.ok ? '' : JSON.stringify(p3.error));
    if (p3.ok) {
      const idx = path.join(snapDir, 'index.js');
      check('快照内容为 v1（不含 v2）',
        fs.existsSync(idx) && !fs.readFileSync(idx, 'utf8').includes('v2'));
      check('快照不含后续新增文件', !fs.existsSync(path.join(snapDir, 'src', 'lib', 'new.js')));
    }

    // ---------- 大文件跳过 ----------
    section('错误分支：大文件预检');
    const bigDir = path.join(testRoot, 'bigfile');
    fs.mkdirSync(bigDir, { recursive: true });
    fs.writeFileSync(path.join(bigDir, 'small.txt'), 'ok');
    fs.writeFileSync(path.join(bigDir, 'huge.bin'), Buffer.alloc(101 * 1024 * 1024));
    const bigReport = safety.preflight(bigDir);
    check('检出超过 100MB 文件', bigReport.large.length === 1, JSON.stringify(bigReport.large));
    check('报出正确大小', bigReport.large[0] && bigReport.large[0].sizeMB === 101,
      bigReport.large[0] ? String(bigReport.large[0].sizeMB) : 'none');
    fs.rmSync(path.join(bigDir, 'huge.bin'), { force: true });

    // ---------- 快照保留上限 ----------
    section('快照保留上限');
    const finalTags = await transport.listTags(token, owner, repoName);
    check('快照数量正确', finalTags.filter((t) => t.startsWith('backup-')).length === 2,
      finalTags.join(','));

  } catch (e) {
    fail++;
    console.log('\n异常中断: ' + e.message);
    console.log(e.stack);
  } finally {
    section('清理');
    for (const full of createdRepos) {
      const del = await github.deleteRepo(token, full);
      if (del.ok) {
        check(`测试仓库 ${full} 已删除`, true);
      } else {
        console.log(`  提示  测试仓库 ${full} 无法自动删除（token 缺 delete_repo scope）`);
        console.log(`        请手动删除：https://github.com/${full}`);
      }
    }
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
      check('本地测试目录已清理', true);
    } catch (e) {
      check('本地测试目录已清理', false, e.message);
    }
  }

  console.log(`\n${'='.repeat(40)}`);
  console.log(`结果: ${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(40));
  process.exit(fail === 0 ? 0 : 1);
})();
