'use strict';

/**
 * 清理测试仓库。
 *
 * 策略：
 *   1. 先尝试删除（需要 delete_repo scope）
 *   2. 删不掉则归档（只需 repo scope，可逆）
 *
 * 本机情况：代理封锁了 github.com，导致 GCM 无法重新授权补 scope，
 * 现有 token 永远拿不到 delete_repo，因此实际走归档路径。
 * 归档后仓库变为只读并从 GitHub 网页列表淡出，数据保留，可随时取消归档。
 *
 * 用法：
 *   node scripts/cleanup-test-repos.js              # 删除优先，失败转归档
 *   node scripts/cleanup-test-repos.js --archive-only  # 只归档
 *   node scripts/cleanup-test-repos.js --delete-only   # 只删除
 */

const github = require('../src/main/github');

const TEST_PREFIX = 'cbt-';

function arg(name) {
  return process.argv.includes(name);
}

(async () => {
  const deleteOnly = arg('--delete-only');
  const archiveOnly = arg('--archive-only');

  console.log('=== 1. 查找测试仓库 ===');
  const t = await github.getToken();
  if (!t.ok) {
    console.log('FAIL 无法获取 token:', t.error);
    process.exit(1);
  }

  // 清理脚本需要看到已归档的仓库，才能复查它们是否真的处理过
  const found = await github.listRepos(t.token, 100, true);
  if (!found.ok) {
    console.log('FAIL 列出仓库失败:', found.error);
    process.exit(1);
  }

  const repos = found.repos.filter((x) => x.name.startsWith(TEST_PREFIX));
  if (repos.length === 0) {
    console.log('没有 cbt- 前缀的测试仓库，无需清理。');
    return;
  }

  const active = repos.filter((x) => !x.archived);
  console.log(`发现 ${repos.length} 个测试仓库（其中 ${active.length} 个未归档）：`);
  repos.forEach((r) => console.log(`  ${r.fullName}${r.archived ? '  [已归档]' : ''}`));

  const results = { deleted: [], archived: [], failed: [] };

  console.log('\n=== 2. 删除 ===');
  for (const repo of repos) {
    if (archiveOnly) {
      console.log(`  ${repo.fullName} — 跳过（仅归档模式）`);
      continue;
    }
    if (repo.archived) {
      // 已归档仓库删除同样需要 delete_repo，archive=true 时报"read-only"
      console.log(`  ${repo.fullName} — 已归档，删除需 delete_repo 权限`);
      continue;
    }
    const r = await github.deleteRepo(t.token, repo.fullName);
    if (r.ok) {
      console.log(`  已删除 ${repo.fullName}`);
      results.deleted.push(repo.fullName);
    } else {
      console.log(`  无法删除 ${repo.fullName}`);
    }
  }

  if (!archiveOnly) {
    const remaining = repos.filter(
      (r) => !results.deleted.includes(r.fullName) && !r.archived
    );
    if (remaining.length === 0) {
      console.log('\n没有可处理的活跃测试仓库。');
      report(results);
      return;
    }

    console.log('\n=== 3. 归档（删除权限不可用时的替代方案）===');
    console.log('  说明：归档后仓库变为只读并从 GitHub 网页列表淡出，数据仍保留，可随时取消归档。');
    for (const repo of remaining) {
      const r = await github.archiveRepo(t.token, repo.fullName);
      if (r.ok) {
        console.log(`  已归档 ${repo.fullName}`);
        results.archived.push(repo.fullName);
      } else {
        console.log(`  归档失败 ${repo.fullName}: ${r.error}`);
        results.failed.push(repo.fullName);
      }
    }
  }

  report(results);

  console.log('\n=== 验证 ===');
  const after = await github.listRepos(t.token, 100, true);
  if (after.ok) {
    const left = after.repos.filter((x) => x.name.startsWith(TEST_PREFIX));
    const stillActive = left.filter((x) => !x.archived);
    console.log(`账号剩余 cbt- 测试仓库: ${left.length} 个（其中未归档 ${stillActive.length} 个）`);
    left.forEach((r) => console.log(`  ${r.fullName}${r.archived ? '  [已归档]' : '  [活跃]'}`));
    if (stillActive.length === 0) {
      console.log('  全部已归档，GitHub 网页列表不再显示活跃测试仓库。');
    }
  }

  const yours = after.ok
    ? after.repos.filter((x) => !x.name.startsWith(TEST_PREFIX))
    : [];
  console.log(`\n你原有的仓库 (${yours.length} 个) 完好无损：`);
  yours.forEach((r) => console.log('  ' + r.fullName));

  process.exit(results.failed.length ? 1 : 0);
})().catch((e) => {
  console.error('ERROR:', e.message);
  console.error(e.stack);
  process.exit(1);
});

function report(results) {
  console.log('\n=== 结果 ===');
  console.log(`  删除 ${results.deleted.length} 个，归档 ${results.archived.length} 个，失败 ${results.failed.length} 个`);
  if (results.failed.length) {
    console.log('\n  需手动处理：');
    results.failed.forEach((f) => console.log('    https://github.com/' + f));
  }
}
