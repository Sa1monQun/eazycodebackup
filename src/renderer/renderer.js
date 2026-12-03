'use strict';

/* ---------------- 通用 ---------------- */

const $ = (id) => document.getElementById(id);

/** 当前登录账号，供仓库列表与建仓使用 */
let currentUser = null;
/** 仓库列表缓存 */
let repoCache = [];
/** 预检结果缓存，含用户勾选的敏感文件 */
let preflightData = null;

/* ---------------- 标签页切换 ---------------- */

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

/* ---------------- 环境检查 ---------------- */

async function checkEnv() {
  const el = $('env-status');
  el.textContent = '检查环境…';
  el.className = 'env-status';
  const r = await window.api.checkEnv();
  if (r.ok) {
    currentUser = { login: r.login, name: r.name };
    el.textContent = `已登录 ${r.login} · git 就绪`;
    el.className = 'env-status ok';
    await loadRepos();
  } else {
    currentUser = null;
    el.textContent = r.error || '环境异常';
    el.className = 'env-status bad';
    await loadRepos();
  }
}

/* ---------------- 仓库列表 ---------------- */

async function loadRepos() {
  const selects = [$('b-repo-select'), $('p-repo-select')];
  const r = await window.api.listRepos();
  if (!r.ok) {
    selects.forEach((s) => {
      s.innerHTML = '<option value="">加载失败</option>';
    });
    return;
  }
  repoCache = r.repos;
  const opts = ['<option value="">— 我的仓库 —</option>']
    .concat(
      repoCache.map(
        (x) =>
          `<option value="${x.fullName}">${x.fullName}${x.private ? ' (私有)' : ''}</option>`
      )
    )
    .join('');
  selects.forEach((s) => {
    s.innerHTML = opts;
  });
}

/* ---------------- 备份：目录选择与预检 ---------------- */

$('b-pick').addEventListener('click', pickBackupDir);

async function pickBackupDir() {
  const r = await window.api.pickDirectory();
  if (!r.ok) return;
  $('b-dir').value = r.dir;
  await runPreflight(r.dir);
}

async function runPreflight(dir) {
  const box = $('b-preflight');
  box.classList.add('hidden');
  preflightData = null;

  const r = await window.api.preflight(dir);
  if (!r.ok) {
    box.innerHTML = `<div class="pf-row"><span class="pf-label">无法读取</span><span class="pf-value">${escapeHtml(r.error)}</span></div>`;
    box.classList.remove('hidden');
    return;
  }

  preflightData = r;
  let html = '';

  html += `<div class="pf-row">
    <span class="pf-label">项目类型</span>
    <span class="pf-value">${escapeHtml(r.template.label)}
      ${r.gitignoreExists ? '<span class="badge ok">已有 .gitignore</span>' : '<span class="badge">将自动生成</span>'}
    </span></div>`;

  html += `<div class="pf-row">
    <span class="pf-label">扫描文件</span>
    <span class="pf-value">${r.scanned} 个${r.skippedDirs.length ? `，跳过 ${r.skippedDirs.length} 个依赖目录` : ''}</span></div>`;

  if (r.sensitive.length) {
    html += `<div class="pf-row">
      <span class="pf-label">敏感文件</span>
      <span class="pf-value"><span class="badge danger">默认排除 ${r.sensitive.length} 个</span>
      </span></div>
      <ul class="checkbox-list" id="sensitive-list">
        ${r.sensitive
          .map(
            (s) => `<li><label>
              <input type="checkbox" data-path="${escapeHtml(s.path)}">
              <span>${escapeHtml(s.path)} <span class="badge warn">${escapeHtml(s.label)}</span></span>
            </label></li>`
          )
          .join('')}
      </ul>
      <p class="hint">默认不备份。若确认其中不含真实密钥，可勾选纳入。</p>`;
  }

  if (r.large.length) {
    html += `<div class="pf-row">
      <span class="pf-label">超大文件</span>
      <span class="pf-value"><span class="badge danger">跳过 ${r.large.length} 个（超过 100MB）</span></span></div>
      <ul class="pf-list">
        ${r.large.map((l) => `<li>${escapeHtml(l.path)} — ${l.sizeMB}MB</li>`).join('')}
      </ul>
      <p class="hint">GitHub 单文件硬限制 100MB，请配置 Git LFS 或移出仓库。</p>`;
  }

  box.innerHTML = html;
  box.classList.remove('hidden');
}

/* ---------------- 备份：模式切换 ---------------- */

document.querySelectorAll('input[name="b-mode"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    const mode = document.querySelector('input[name="b-mode"]:checked').value;
    $('b-existing').classList.toggle('hidden', mode !== 'existing');
    $('b-new').classList.toggle('hidden', mode !== 'new');
  });
});

/* ---------------- 拉取：模式切换 ---------------- */

document.querySelectorAll('input[name="p-ref"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    const mode = document.querySelector('input[name="p-ref"]:checked').value;
    $('p-tag-row').classList.toggle('hidden', mode !== 'tag');
  });
});

document.querySelectorAll('input[name="p-merge"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    const mode = document.querySelector('input[name="p-merge"]:checked').value;
    $('p-merge-hint').textContent = mode === 'allow'
      ? '合并模式会用远程版本覆盖同名文件，本地独有文件保留，操作前会再次确认。'
      : '目标目录非空时停止执行并提示，请改选空目录或切换到合并模式。';
  });
});

$('p-pick').addEventListener('click', pickPullDir);

async function pickPullDir() {
  const r = await window.api.pickDirectory();
  if (!r.ok) return;
  $('p-dir').value = r.dir;
}

/* ---------------- 应用菜单命令 ---------------- */

window.api.onMenu(async (command) => {
  if (command === 'menu:pickBackupDir') {
    document.querySelector('[data-tab="backup"]').click();
    await pickBackupDir();
  } else if (command === 'menu:pickPullDir') {
    document.querySelector('[data-tab="pull"]').click();
    await pickPullDir();
  } else if (command === 'menu:refreshRepos') {
    await loadRepos();
    const el = $('env-status');
    el.textContent = '仓库列表已刷新';
    el.className = 'env-status ok';
    setTimeout(checkEnv, 1200);
  }
});

/* ---------------- 执行备份 ---------------- */

$('b-run').addEventListener('click', async () => {
  const dir = $('b-dir').value.trim();
  if (!dir) {
    showError({ title: '请选择目录', hint: '先选择要备份的本地项目目录。', detail: '' });
    return;
  }

  const mode = document.querySelector('input[name="b-mode"]:checked').value;
  const target = { mode };

  if (mode === 'new') {
    const name = $('b-new-name').value.trim();
    if (!name) {
      showError({ title: '请填写仓库名', hint: '新建仓库需要一个名称。', detail: '' });
      return;
    }
    target.repoName = name;
    target.description = $('b-new-desc').value.trim();
    target.isPrivate = document.querySelector('input[name="b-vis"]:checked').value === 'private';
  } else {
    const selected = $('b-repo-select').value;
    const typed = $('b-repo-url').value.trim();
    if (selected) {
      target.repoFullName = selected;
    } else if (typed) {
      target.repoUrl = typed;
    } else {
      showError({ title: '请选择仓库', hint: '从下拉框选择一个仓库，或粘贴仓库地址。', detail: '' });
      return;
    }
  }

  // 用户勾选纳入的敏感文件
  const includeSensitive = [];
  const list = $('sensitive-list');
  if (list) {
    list.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => {
      includeSensitive.push(cb.dataset.path);
    });
  }

  const keep = Math.max(1, parseInt($('b-keep').value, 10) || 30);

  await runOperation(
    '备份',
    () => window.api.backup({
      dir,
      target,
      includeSensitive,
      keepSnapshots: keep
    })
  );
});

/* ---------------- 执行拉取 ---------------- */

$('p-run').addEventListener('click', async () => {
  const selected = $('p-repo-select').value;
  const typed = $('p-repo-url').value.trim();
  if (!selected && !typed) {
    showError({ title: '请选择仓库', hint: '从下拉框选择一个仓库，或粘贴仓库地址。', detail: '' });
    return;
  }
  const dir = $('p-dir').value.trim();
  if (!dir) {
    showError({ title: '请选择目标文件夹', hint: '拉取需要一个本地目标目录。', detail: '' });
    return;
  }

  const refMode = document.querySelector('input[name="p-ref"]:checked').value;
  const ref = refMode === 'tag' ? $('p-tag').value.trim() : '';
  const allowMerge = document.querySelector('input[name="p-merge"]:checked').value === 'allow';

  const params = {
    repoFullName: selected || null,
    repoUrl: selected ? null : typed,
    targetDir: dir,
    ref: ref || null,
    allowMerge
  };

  // 合并模式下，目标非空时先预览影响并要求二次确认
  if (allowMerge) {
    const confirmed = await confirmMerge(params);
    if (!confirmed) return;
  }

  await runOperation('拉取', () => window.api.pull(params));
});

/* ---------------- 合并二次确认 ---------------- */

/**
 * 预览合并影响并弹出确认框。
 * @returns {Promise<boolean>} 用户确认则返回 true
 */
async function confirmMerge(params) {
  const preview = await window.api.previewMerge(params);
  if (!preview.ok) {
    showError({
      title: '无法检查目标目录',
      hint: preview.error || '无法读取远程仓库内容。',
      detail: ''
    });
    return false;
  }

  const m = preview.merge;
  const overwrite = m.willOverwrite || [];
  const keep = m.willKeep || [];
  const conflicts = m.conflicts || [];
  const wt = m.worktree || {};

  // 目标为空就不需要确认
  if (overwrite.length === 0 && conflicts.length === 0) {
    return true;
  }

  $('cf-summary').innerHTML =
    `目标目录 <code>${escapeHtml(params.targetDir)}</code> 已有内容。` +
    `远程版本来自 <code>${escapeHtml(preview.repo)}</code>（${escapeHtml(preview.ref)}），` +
    `共 ${m.remoteFileCount} 个文件。`;

  // 未提交改动警告 —— 最重要的一条
  const warns = [];
  if (wt.isRepo && wt.dirty) {
    warns.push(
      `本地是 git 仓库且有 <strong>${wt.changedCount} 个未提交的改动</strong>，` +
      '这些改动会被远程版本覆盖后丢失。建议先提交或 stash。'
    );
  }
  if (conflicts.length) {
    warns.push(
      `检测到 <strong>${conflicts.length} 处类型冲突</strong>（同一路径本地与远程一个是文件一个是目录），` +
      '这类位置无法正常合并，可能导致解包失败。'
    );
  }
  if (wt.isRepo) {
    warns.push(
      '本地 .git 目录不会被覆盖（GitHub 的压缩包不含版本库），' +
      `覆盖后可用 git status 查看差异，当前分支：${escapeHtml(wt.branch || '未知')}。`
    );
  } else {
    warns.push(
      '目标目录不是 git 仓库，覆盖后无法用 git 查看差异，' +
      '建议先备份其中需要保留的内容。'
    );
  }

  const warnEl = $('cf-warn');
  if (warns.length) {
    warnEl.innerHTML = warns.map((w) => `<div class="confirm-warn-item">${w}</div>`).join('');
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  // 覆盖清单
  $('cf-overwrite-count').textContent = String(overwrite.length);
  const owList = $('cf-overwrite');
  owList.innerHTML = overwrite.length
    ? overwrite.slice(0, 50).map((p) => `<li>${escapeHtml(p)}</li>`).join('') +
      (overwrite.length > 50 ? `<li class="more">…另有 ${overwrite.length - 50} 个</li>` : '')
    : '<li class="more">无</li>';

  // 冲突清单
  if (conflicts.length) {
    owList.innerHTML =
      conflicts.map((c) => `<li class="conflict">${escapeHtml(c.path)}（本地${c.localType} / 远程${c.remoteType}）</li>`).join('') +
      (overwrite.length ? `<li class="more">另有 ${overwrite.length} 个同名文件被覆盖</li>` : '');
  }

  // 保留清单
  $('cf-keep-count').textContent = String(keep.length);
  $('cf-keep').innerHTML = keep.length
    ? keep.slice(0, 30).map((p) => `<li>${escapeHtml(p)}</li>`).join('') +
      (keep.length > 30 ? `<li class="more">…另有 ${keep.length - 30} 个</li>` : '')
    : '<li class="more">无</li>';

  return new Promise((resolve) => {
    const modal = $('confirm-modal');
    const onConfirm = () => { cleanup(); modal.classList.add('hidden'); resolve(true); };
    const onCancel = () => { cleanup(); modal.classList.add('hidden'); resolve(false); };
    const onBackdrop = (e) => { if (e.target.id === 'confirm-modal') onCancel(); };
    function cleanup() {
      $('cf-confirm').removeEventListener('click', onConfirm);
      $('cf-cancel').removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
    }
    $('cf-confirm').addEventListener('click', onConfirm);
    $('cf-cancel').addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    modal.classList.remove('hidden');
  });
}

/* ---------------- 执行流程封装 ---------------- */

async function runOperation(title, fn) {
  const panel = $('log-panel');
  const body = $('log-body');
  $('log-title').textContent = `${title}执行日志`;
  body.innerHTML = '';
  panel.classList.remove('hidden');

  const buttons = document.querySelectorAll('main .btn.primary');
  buttons.forEach((b) => { b.disabled = true; });

  try {
    const r = await fn();
    renderLog(body, r.log || []);
    if (r.ok) {
      appendLog(body, `✓ ${title}完成`, 'ok');
      if (r.tag) appendLog(body, `  快照 ${r.tag}`, 'ok');
      if (r.snapshotsRemoved) appendLog(body, `  清理旧快照 ${r.snapshotsRemoved} 个`, 'ok');
    } else {
      appendLog(body, `✗ ${title}失败`, 'fail');
      const err = r.error || {};
      showError({
        title: err.title || '操作失败',
        hint: err.hint || '请查看日志了解详情。',
        detail: err.detail || '',
        link: r.repo && r.repo.fullName ? `https://github.com/${r.repo.fullName}` : null
      });
    }
  } catch (e) {
    appendLog(body, `✗ ${title}异常：${e.message}`, 'fail');
    showError({ title: '程序异常', hint: '发生了未预期的错误。', detail: e.stack || e.message });
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

function renderLog(body, lines) {
  body.innerHTML = '';
  lines.forEach((l) => appendLog(body, l, 'step'));
}

function appendLog(body, text, cls) {
  const div = document.createElement('div');
  div.className = cls;
  div.textContent = text;
  body.appendChild(div);
  body.scrollTop = body.scrollHeight;
}

/* ---------------- 错误弹窗 ---------------- */

function showError({ title, hint, detail, link }) {
  $('err-title').textContent = title;
  $('err-hint').textContent = hint;
  $('err-detail').textContent = detail || '';
  $('err-detail').classList.toggle('hidden', !detail);

  const linkEl = $('err-link');
  if (link) {
    linkEl.href = link;
    linkEl.classList.remove('hidden');
    linkEl.onclick = (e) => {
      e.preventDefault();
      window.api.openExternal(link);
    };
  } else {
    linkEl.classList.add('hidden');
  }

  $('error-modal').classList.remove('hidden');
}

$('err-close').addEventListener('click', () => {
  $('error-modal').classList.add('hidden');
});

$('error-modal').addEventListener('click', (e) => {
  if (e.target.id === 'error-modal') {
    $('error-modal').classList.add('hidden');
  }
});

$('log-close').addEventListener('click', () => {
  $('log-panel').classList.add('hidden');
});

/* ---------------- 工具 ---------------- */

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------------- 启动 ---------------- */

checkEnv();
