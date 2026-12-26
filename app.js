(function () {
  'use strict';

  const Archive = window.GitZipArchive;
  const Storage = window.GitZipStorage;
  const GitHub = window.GitZipGitHub;

  const state = {
    token: Storage.getToken(),
    user: Storage.getUser(),
    repos: Storage.getCachedRepos(),
    selectedRepo: null,      // { owner, name, full_name, default_branch }
    selectedBranch: 'main',
    targetFolder: '',
    remoteTree: null,        // { isEmpty, commitSha, treeSha, files, cachedAt, fromCache }
    sourceName: '',
    rawFiles: [],            // [{ rawPath, bytes, size }]
    rootFolder: null,
    diff: null,              // { added, modified, missing, unchanged }
    diffFilter: 'changed',
    isBusy: false
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, duration = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove('show'), duration);
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDate(ts) {
    try {
      return new Date(ts).toLocaleString(undefined, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
      });
    } catch {
      return '';
    }
  }

  function updateNetworkUI() {
    const online = navigator.onLine;
    const pill = $('netStatus');
    const txt = $('netStatusText');
    pill.classList.toggle('offline', !online);
    txt.textContent = online ? 'Online' : 'Offline';
    $('pushBtn').textContent = online ? 'Sync Changes to GitHub' : 'Offline — Use Queue Below';
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    if (tabName === 'queue') renderQueue();
    if (tabName === 'history') renderHistory();
  }

  function updateAuthUI() {
    const signedIn = !!(state.token && state.user);
    $('authPromptCard').classList.toggle('hidden', signedIn);
    $('repoCard').classList.toggle('hidden', !signedIn);
    $('sourceCard').classList.toggle('hidden', !signedIn);

    if (signedIn) {
      $('headerUser').textContent = `@${state.user.login}`;
      $('accountName').textContent = state.user.name || state.user.login;
      $('accountLogin').textContent = `@${state.user.login}`;
      if (state.user.avatar_url) {
        $('accountAvatar').src = state.user.avatar_url;
        $('accountAvatar').classList.remove('hidden');
      }
      $('signOutBtn').classList.remove('hidden');
    } else {
      $('headerUser').textContent = 'Not signed in';
      $('accountName').textContent = 'Not connected';
      $('accountLogin').textContent = 'Sign in with a GitHub token below';
      $('accountAvatar').classList.add('hidden');
      $('signOutBtn').classList.add('hidden');
      $('diffCard').classList.add('hidden');
    }
  }

  async function handleLogin(rawToken) {
    const token = (rawToken || '').trim();
    if (!token) {
      showToast('Paste your GitHub token first');
      return;
    }
    if (!navigator.onLine) {
      showToast('Connect to the internet once to verify your token');
      return;
    }

    try {
      showToast('Verifying GitHub token...');
      const user = await GitHub.verifyToken(token);
      state.token = token;
      state.user = user;
      Storage.setToken(token);
      Storage.setUser(user);
      $('quickTokenInput').value = '';
      $('settingsTokenInput').value = '';
      updateAuthUI();
      showToast(`Signed in as @${user.login}`);
      await loadRepositories(true);
    } catch (err) {
      showToast(err.message, 4200);
    }
  }

  function renderRepoDropdown(filterText = '') {
    const select = $('repoSelect');
    const q = filterText.trim().toLowerCase();
    const filtered = state.repos.filter((r) => !q || r.full_name.toLowerCase().includes(q));
    const currentVal = state.selectedRepo ? state.selectedRepo.full_name : '';

    select.innerHTML = '<option value="">Select a repository...</option>';
    for (const r of filtered) {
      const opt = document.createElement('option');
      opt.value = r.full_name;
      opt.textContent = `${r.full_name}${r.private ? ' (Private)' : ''}`;
      if (r.full_name === currentVal) opt.selected = true;
      select.appendChild(opt);
    }
  }

  async function loadRepositories(forceRemote = false) {
    if (!state.token) return;
    if (forceRemote && navigator.onLine) {
      try {
        $('refreshReposBtn').disabled = true;
        $('refreshReposBtn').textContent = 'Loading...';
        const repos = await GitHub.listRepositories(state.token);
        state.repos = repos;
        Storage.setCachedRepos(repos);
      } catch (err) {
        showToast(err.message, 3800);
      } finally {
        $('refreshReposBtn').disabled = false;
        $('refreshReposBtn').textContent = 'Refresh';
      }
    }

    renderRepoDropdown($('repoSearch').value);

    // Restore last selected repository
    const prefs = Storage.getPrefs();
    if (!state.selectedRepo && prefs.lastRepo) {
      const found = state.repos.find((r) => r.full_name === prefs.lastRepo);
      if (found) {
        await selectRepository(found, prefs.lastBranch);
      }
    }
  }

  async function selectRepository(repoObj, preferredBranch) {
    state.selectedRepo = repoObj;
    if (!repoObj) {
      state.remoteTree = null;
      $('treeCacheHint').textContent = 'Select a repository to load its file tree.';
      return;
    }

    $('repoSelect').value = repoObj.full_name;
    Storage.savePrefs({ lastRepo: repoObj.full_name });

    const branchSelect = $('branchSelect');
    let branches = [repoObj.default_branch || 'main'];

    if (navigator.onLine) {
      try {
        const remoteBranches = await GitHub.listBranches(state.token, repoObj.owner, repoObj.name);
        if (remoteBranches.length > 0) branches = remoteBranches;
      } catch {
        // Fallback to default branch
      }
    }

    branchSelect.innerHTML = '';
    for (const b of branches) {
      const opt = document.createElement('option');
      opt.value = b;
      opt.textContent = b;
      branchSelect.appendChild(opt);
    }

    const chosenBranch = (preferredBranch && branches.includes(preferredBranch))
      ? preferredBranch
      : (branches.includes(repoObj.default_branch) ? repoObj.default_branch : branches[0]);

    state.selectedBranch = chosenBranch;
    branchSelect.value = chosenBranch;
    Storage.savePrefs({ lastBranch: chosenBranch });

    await loadRemoteTree();
  }

  async function loadRemoteTree() {
    if (!state.selectedRepo) return;
    const { owner, name } = state.selectedRepo;
    const branch = state.selectedBranch;
    const hint = $('treeCacheHint');

    if (navigator.onLine) {
      hint.textContent = `Loading live file tree for ${owner}/${name} (${branch})...`;
      try {
        const tree = await GitHub.fetchRepoTree(state.token, owner, name, branch);
        state.remoteTree = { ...tree, fromCache: false, cachedAt: Date.now() };
        await Storage.saveTreeCache(owner, name, branch, tree);
        const count = Object.keys(tree.files).length;
        hint.textContent = tree.isEmpty
          ? 'Repository is empty (ready for initial commit).'
          : `Synced live tree: ${count} file${count === 1 ? '' : 's'} on "${branch}" (cached for offline use).`;
        if (state.rawFiles.length > 0) await refreshDiff();
        return;
      } catch (err) {
        showToast(err.message, 4000);
      }
    }

    // Offline fallback: use IndexedDB cached tree
    const cached = await Storage.getTreeCache(owner, name, branch);
    if (cached) {
      state.remoteTree = { ...cached, fromCache: true };
      const count = Object.keys(cached.files || {}).length;
      hint.textContent = `Offline mode — using cached tree (${count} files from ${formatDate(cached.cachedAt)}).`;
    } else {
      state.remoteTree = { isEmpty: false, files: {}, fromCache: true, noCache: true };
      hint.textContent = 'Offline mode — no cached tree for this repo yet. Files will be queued and diffed on push.';
    }

    if (state.rawFiles.length > 0) await refreshDiff();
  }

  function smartConfigureRootStrip() {
    const rootFolder = Archive.detectSingleRootFolder(state.rawFiles);
    state.rootFolder = rootFolder;

    const stripRow = $('stripRootRow');
    const stripToggle = $('stripRootToggle');
    const wrapperSpan = $('wrapperFolderName');
    const subSpan = $('stripRootSub');

    if (!rootFolder) {
      stripRow.classList.add('hidden');
      stripToggle.checked = false;
      return;
    }

    stripRow.classList.remove('hidden');
    wrapperSpan.textContent = rootFolder + '/';

    // Smart relevant-folder detection:
    // If the ZIP's wrapper folder ALREADY exists as a top-level folder in the repo
    // (and no custom Target Folder is typed), keep the folder intact by default so it updates that exact folder!
    const remotePaths = Object.keys((state.remoteTree && state.remoteTree.files) || {});
    const targetFolder = $('targetFolderInput').value.trim();
    const repoHasSameTopFolder = !targetFolder && remotePaths.some((p) => p.startsWith(rootFolder + '/'));

    if (repoHasSameTopFolder) {
      stripToggle.checked = false;
      subSpan.textContent = `Auto-matched existing "${rootFolder}/" folder in repo (keeping folder path intact).`;
    } else {
      stripToggle.checked = true;
      subSpan.textContent = `Strips "${rootFolder}/" so files map directly into the target folder.`;
    }
  }

  async function handleLocalSelection(type, fileOrList) {
    if (!state.selectedRepo) {
      showToast('Select a GitHub repository first');
      return;
    }

    const infoBox = $('sourceInfo');
    infoBox.classList.remove('hidden', 'alert-danger');
    infoBox.classList.add('alert-info');
    infoBox.textContent = 'Reading and extracting files locally...';

    try {
      let result;
      if (type === 'zip') {
        state.sourceName = fileOrList.name;
        result = await Archive.extractZipFile(fileOrList, (done, total, path) => {
          infoBox.textContent = `Unzipping (${done}/${total}): ${path}`;
        });
      } else {
        state.sourceName = type === 'folder' ? 'Selected Folder' : `${fileOrList.length} selected files`;
        result = await Archive.extractFileList(fileOrList, (done, total, path) => {
          infoBox.textContent = `Reading (${done}/${total}): ${path}`;
        });
      }

      if (result.files.length === 0) {
        throw new Error('No usable files were found in the selection.');
      }

      state.rawFiles = result.files;
      const totalSize = result.files.reduce((sum, f) => sum + f.size, 0);
      infoBox.textContent = `Loaded "${state.sourceName}" — ${result.files.length} files (${formatBytes(totalSize)})${result.skippedCount ? `, skipped ${result.skippedCount} OS junk files` : ''}.`;

      smartConfigureRootStrip();

      const defaultMsg = `Update ${state.targetFolder ? state.targetFolder + ' ' : ''}from ${state.sourceName}`;
      $('commitMsgInput').value = defaultMsg;

      await refreshDiff();
    } catch (err) {
      infoBox.classList.remove('alert-info');
      infoBox.classList.add('alert-danger');
      infoBox.textContent = err.message;
      $('diffCard').classList.add('hidden');
    }
  }

  async function refreshDiff() {
    if (!state.selectedRepo || state.rawFiles.length === 0) return;

    const stripRoot = $('stripRootToggle').checked && !!state.rootFolder;
    const targetFolder = $('targetFolderInput').value.trim();
    state.targetFolder = targetFolder;

    const resolved = Archive.resolveTargetPaths(state.rawFiles, {
      stripRoot,
      rootFolder: state.rootFolder,
      targetFolder
    });

    const remoteFiles = (state.remoteTree && state.remoteTree.files) || {};
    const diff = await GitHub.computeDiff(resolved, remoteFiles, targetFolder);

    // Apply deleteMissingToggle state
    const deleteOn = $('deleteMissingToggle').checked;
    for (const item of diff.missing) {
      item.selected = deleteOn;
    }

    state.diff = diff;
    $('diffCard').classList.remove('hidden');
    $('syncResultBox').classList.add('hidden');
    $('emptyRepoNotice').classList.toggle('hidden', !(state.remoteTree && state.remoteTree.isEmpty));

    // Check for .github/workflows/ files
    const hasWorkflows = [...diff.added, ...diff.modified, ...diff.missing].some((f) =>
      f.path.startsWith('.github/workflows/')
    );
    $('workflowWarn').classList.toggle('hidden', !hasWorkflows);

    renderDiffSummaryAndList();
  }

  function getSelectedChanges() {
    if (!state.diff) return { uploads: [], deletes: [] };
    const uploads = [
      ...state.diff.added.filter((f) => f.selected),
      ...state.diff.modified.filter((f) => f.selected)
    ];
    const deletes = state.diff.missing.filter((f) => f.selected).map((f) => f.path);
    return { uploads, deletes };
  }

  function renderDiffSummaryAndList() {
    if (!state.diff) return;
    const { added, modified, missing, unchanged } = state.diff;

    $('countAdded').textContent = added.length;
    $('countModified').textContent = modified.length;
    $('countDeleted').textContent = missing.filter((m) => m.selected).length;
    $('countUnchanged').textContent = unchanged.length;

    let items = [];
    const labelMap = {
      changed: 'All Changes',
      added: 'Added Files',
      modified: 'Updated Files',
      deleted: 'Missing in ZIP (Optional Delete)',
      unchanged: 'Unchanged Files (Skipped)'
    };
    $('filterLabel').textContent = `Showing: ${labelMap[state.diffFilter] || 'All Changes'}`;

    if (state.diffFilter === 'changed') {
      items = [...added, ...modified, ...missing.filter((m) => m.selected)];
    } else if (state.diffFilter === 'added') {
      items = added;
    } else if (state.diffFilter === 'modified') {
      items = modified;
    } else if (state.diffFilter === 'deleted') {
      items = missing;
    } else if (state.diffFilter === 'unchanged') {
      items = unchanged;
    }

    const listEl = $('diffList');
    if (items.length === 0) {
      listEl.innerHTML = '<div class="empty-state">No files in this category.</div>';
    } else {
      listEl.innerHTML = '';
      for (const item of items) {
        const row = document.createElement('label');
        row.className = 'diff-item';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!item.selected;
        cb.disabled = item.status === 'unchanged';
        cb.addEventListener('change', () => {
          item.selected = cb.checked;
          $('countDeleted').textContent = state.diff.missing.filter((m) => m.selected).length;
          updatePushButtonState();
        });

        const badge = document.createElement('span');
        badge.className = `diff-badge b-${item.status}`;
        badge.textContent = item.status === 'added' ? 'ADD'
          : item.status === 'modified' ? 'MOD'
          : item.status === 'deleted' ? 'DEL' : 'SAME';

        const pathEl = document.createElement('span');
        pathEl.className = 'diff-path';
        pathEl.textContent = item.path;

        const sizeEl = document.createElement('span');
        sizeEl.className = 'diff-size';
        sizeEl.textContent = formatBytes(item.size);

        row.append(cb, badge, pathEl, sizeEl);
        listEl.appendChild(row);
      }
    }

    updatePushButtonState();
  }

  function updatePushButtonState() {
    const { uploads, deletes } = getSelectedChanges();
    const total = uploads.length + deletes.length;
    const online = navigator.onLine;
    $('pushBtn').disabled = state.isBusy || total === 0 || !online;
    $('queueOfflineBtn').disabled = state.isBusy || total === 0;
    if (online) {
      $('pushBtn').textContent = total === 0
        ? 'Already Up to Date'
        : `Sync ${total} Change${total === 1 ? '' : 's'} in 1 Commit`;
    } else {
      $('pushBtn').textContent = 'Offline — Save to Queue Below';
    }
  }

  async function executePush() {
    if (state.isBusy || !state.selectedRepo) return;
    const { uploads, deletes } = getSelectedChanges();
    if (uploads.length + deletes.length === 0) {
      showToast('No changes selected');
      return;
    }

    const commitMessage = $('commitMsgInput').value.trim() || `Update files from ${state.sourceName}`;
    const { owner, name, full_name } = state.selectedRepo;
    const branch = state.selectedBranch;

    state.isBusy = true;
    updatePushButtonState();
    $('progressBox').classList.remove('hidden');
    $('syncResultBox').classList.add('hidden');

    try {
      const res = await GitHub.commitChanges({
        token: state.token,
        owner,
        repo: name,
        branch,
        commitMessage,
        filesToUpload: uploads,
        pathsToDelete: deletes,
        onProgress: (pct, text) => {
          $('progressFill').style.width = `${pct}%`;
          $('progressText').textContent = text;
        }
      });

      await Storage.addHistoryItem({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        repo: full_name,
        branch,
        message: commitMessage,
        commitSha: res.commitSha,
        htmlUrl: res.htmlUrl,
        uploadedCount: res.uploadedCount,
        deletedCount: res.deletedCount
      });

      const resBox = $('syncResultBox');
      resBox.className = 'alert alert-success';
      resBox.innerHTML = `Synced <strong>${res.uploadedCount}</strong> uploaded${res.deletedCount ? `, <strong>${res.deletedCount}</strong> deleted` : ''} in 1 commit. <a href="${res.htmlUrl}" target="_blank" rel="noopener">View commit ${res.commitSha.slice(0, 7)} &rarr;</a>`;
      resBox.classList.remove('hidden');

      showToast('Synced to GitHub!');
      await loadRemoteTree();
    } catch (err) {
      const resBox = $('syncResultBox');
      resBox.className = 'alert alert-danger';
      resBox.textContent = err.message;
      resBox.classList.remove('hidden');
      showToast('Sync failed', 3200);
    } finally {
      state.isBusy = false;
      updatePushButtonState();
    }
  }

  async function saveToOfflineQueue() {
    if (!state.selectedRepo || !state.diff) return;
    const { uploads, deletes } = getSelectedChanges();
    if (uploads.length + deletes.length === 0) {
      showToast('No changes to queue');
      return;
    }

    const commitMessage = $('commitMsgInput').value.trim() || `Update files from ${state.sourceName}`;
    const item = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: Date.now(),
      owner: state.selectedRepo.owner,
      repo: state.selectedRepo.name,
      full_name: state.selectedRepo.full_name,
      branch: state.selectedBranch,
      commitMessage,
      sourceName: state.sourceName,
      uploads: uploads.map((u) => ({ path: u.path, bytes: u.bytes, size: u.size })),
      deletes
    };

    await Storage.addQueueItem(item);
    await refreshQueueBadge();
    showToast('Saved to Offline Queue!');
  }

  async function refreshQueueBadge() {
    const items = await Storage.getQueueItems();
    const badge = $('queueBadge');
    badge.textContent = items.length;
    badge.classList.toggle('hidden', items.length === 0);
  }

  async function renderQueue() {
    const items = await Storage.getQueueItems();
    await refreshQueueBadge();
    const container = $('queueList');

    if (items.length === 0) {
      container.innerHTML = '<div class="empty-state">No queued offline syncs.</div>';
      $('pushAllQueueBtn').disabled = true;
      return;
    }

    $('pushAllQueueBtn').disabled = !navigator.onLine;
    container.innerHTML = '';

    for (const item of items) {
      const div = document.createElement('div');
      div.className = 'list-item';
      div.innerHTML = `
        <div style="font-weight:700;">${escapeHtml(item.full_name)} <span style="color:var(--text-muted);font-weight:500;">(${escapeHtml(item.branch)})</span></div>
        <div style="font-size:13px;margin-top:3px;">${escapeHtml(item.commitMessage)}</div>
        <div class="list-meta">
          <span>+${item.uploads.length} files${item.deletes.length ? `, -${item.deletes.length} del` : ''}</span>
          <span>${formatDate(item.createdAt)}</span>
        </div>
      `;

      const actions = document.createElement('div');
      actions.className = 'list-actions';

      const pushOne = document.createElement('button');
      pushOne.className = 'btn btn-primary btn-sm';
      pushOne.textContent = 'Push Now';
      pushOne.disabled = !navigator.onLine;
      pushOne.addEventListener('click', () => pushQueueItem(item, pushOne));

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = 'Remove';
      delBtn.addEventListener('click', async () => {
        await Storage.deleteQueueItem(item.id);
        renderQueue();
      });

      actions.append(pushOne, delBtn);
      div.appendChild(actions);
      container.appendChild(div);
    }
  }

  async function pushQueueItem(item, btnEl) {
    if (!navigator.onLine) {
      showToast('You are currently offline');
      return;
    }
    if (!state.token) {
      showToast('Sign in to GitHub first');
      return;
    }

    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Pushing...';
    }

    try {
      const res = await GitHub.commitChanges({
        token: state.token,
        owner: item.owner,
        repo: item.repo,
        branch: item.branch,
        commitMessage: item.commitMessage,
        filesToUpload: item.uploads,
        pathsToDelete: item.deletes
      });

      await Storage.addHistoryItem({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        repo: item.full_name,
        branch: item.branch,
        message: item.commitMessage,
        commitSha: res.commitSha,
        htmlUrl: res.htmlUrl,
        uploadedCount: res.uploadedCount,
        deletedCount: res.deletedCount
      });

      await Storage.deleteQueueItem(item.id);
      showToast(`Pushed ${item.full_name}!`);
      await renderQueue();
      if (state.selectedRepo && state.selectedRepo.full_name === item.full_name) {
        await loadRemoteTree();
      }
    } catch (err) {
      showToast(err.message, 4200);
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Retry Push';
      }
    }
  }

  async function renderHistory() {
    const items = await Storage.getHistoryItems();
    const container = $('historyList');

    if (items.length === 0) {
      container.innerHTML = '<div class="empty-state">No sync history yet.</div>';
      return;
    }

    container.innerHTML = '';
    for (const h of items) {
      const div = document.createElement('div');
      div.className = 'list-item';
      div.innerHTML = `
        <div style="font-weight:700;">${escapeHtml(h.repo)} <span style="color:var(--text-muted);font-weight:500;">(${escapeHtml(h.branch)})</span></div>
        <div style="font-size:13px;margin-top:3px;">${escapeHtml(h.message)}</div>
        <div class="list-meta">
          <span>${h.uploadedCount} uploaded${h.deletedCount ? `, ${h.deletedCount} deleted` : ''} &middot; <a href="${h.htmlUrl}" target="_blank" rel="noopener">${h.commitSha.slice(0, 7)}</a></span>
          <span>${formatDate(h.timestamp)}</span>
        </div>
      `;
      container.appendChild(div);
    }
  }

  function wireEvents() {
    // Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Network listeners
    window.addEventListener('online', () => {
      updateNetworkUI();
      updatePushButtonState();
      showToast('Back online');
    });
    window.addEventListener('offline', () => {
      updateNetworkUI();
      updatePushButtonState();
      showToast('Offline mode active');
    });

    // Auth
    $('quickLoginBtn').addEventListener('click', () => handleLogin($('quickTokenInput').value));
    $('saveTokenBtn').addEventListener('click', () => handleLogin($('settingsTokenInput').value));
    $('signOutBtn').addEventListener('click', () => {
      Storage.signOut();
      state.token = '';
      state.user = null;
      state.repos = [];
      state.selectedRepo = null;
      state.remoteTree = null;
      updateAuthUI();
      showToast('Signed out');
    });

    // Repo & branch
    $('refreshReposBtn').addEventListener('click', () => loadRepositories(true));
    $('repoSearch').addEventListener('input', (e) => renderRepoDropdown(e.target.value));
    $('repoSelect').addEventListener('change', async (e) => {
      const repoObj = state.repos.find((r) => r.full_name === e.target.value) || null;
      await selectRepository(repoObj);
    });
    $('branchSelect').addEventListener('change', async (e) => {
      state.selectedBranch = e.target.value;
      Storage.savePrefs({ lastBranch: state.selectedBranch });
      await loadRemoteTree();
    });

    // Manual repo add
    $('addManualRepoBtn').addEventListener('click', async () => {
      const val = $('manualRepoInput').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '');
      const parts = val.split('/').filter(Boolean);
      if (parts.length !== 2) {
        showToast('Enter as owner/repo');
        return;
      }
      const [owner, name] = parts;
      const full_name = `${owner}/${name}`;
      let existing = state.repos.find((r) => r.full_name.toLowerCase() === full_name.toLowerCase());
      if (!existing) {
        existing = { full_name, owner, name, private: false, default_branch: 'main' };
        state.repos.unshift(existing);
        Storage.setCachedRepos(state.repos);
      }
      renderRepoDropdown('');
      $('manualRepoInput').value = '';
      switchTab('sync');
      await selectRepository(existing);
      showToast(`Selected ${full_name}`);
    });

    // Target folder & toggles
    let folderTimer = null;
    $('targetFolderInput').addEventListener('input', () => {
      clearTimeout(folderTimer);
      folderTimer = setTimeout(() => {
        if (state.rawFiles.length > 0) {
          smartConfigureRootStrip();
          refreshDiff();
        }
      }, 300);
    });

    $('stripRootToggle').addEventListener('change', () => refreshDiff());
    $('deleteMissingToggle').addEventListener('change', () => {
      if (!state.diff) return;
      const checked = $('deleteMissingToggle').checked;
      for (const m of state.diff.missing) m.selected = checked;
      renderDiffSummaryAndList();
    });

    // File pickers
    $('zipFileInput').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handleLocalSelection('zip', f);
      e.target.value = '';
    });
    $('folderInput').addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) handleLocalSelection('folder', e.target.files);
      e.target.value = '';
    });
    $('multiFileInput').addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) handleLocalSelection('files', e.target.files);
      e.target.value = '';
    });

    // Diff filter pills
    document.querySelectorAll('.pill-stat').forEach((pill) => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('.pill-stat').forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        state.diffFilter = pill.dataset.filter;
        renderDiffSummaryAndList();
      });
    });

    $('showAllChangesBtn').addEventListener('click', () => {
      document.querySelectorAll('.pill-stat').forEach((p) => p.classList.remove('active'));
      state.diffFilter = 'changed';
      renderDiffSummaryAndList();
    });

    $('rescanBtn').addEventListener('click', async () => {
      await loadRemoteTree();
      await refreshDiff();
      showToast('Re-compared against GitHub');
    });

    // Actions
    $('pushBtn').addEventListener('click', executePush);
    $('queueOfflineBtn').addEventListener('click', saveToOfflineQueue);

    $('pushAllQueueBtn').addEventListener('click', async () => {
      const items = await Storage.getQueueItems();
      for (const item of items) {
        await pushQueueItem(item);
      }
    });

    $('clearHistoryBtn').addEventListener('click', async () => {
      await Storage.clearHistory();
      renderHistory();
      showToast('History cleared');
    });
  }

  async function init() {
    updateNetworkUI();
    updateAuthUI();
    wireEvents();
    await refreshQueueBadge();

    if (state.token && state.user) {
      await loadRepositories(navigator.onLine);
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  init();
})();
