/**
 * GitHub REST & Git Data API engine:
 * - Local Git blob SHA-1 computation ("blob <len>\0<bytes>") for exact diffing
 * - Atomic single-commit multi-file updates + optional deletions (sha: null)
 * - Graceful empty repository bootstrap
 * - Throttled concurrent Base64 blob uploads with automatic retry
 */
(function (global) {
  'use strict';

  const API_BASE = 'https://api.github.com';
  const API_VERSION = '2022-11-28';

  function uint8ToBase64(bytes) {
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, sub);
    }
    return btoa(binary);
  }

  /**
   * Computes exact Git blob SHA-1: SHA1("blob " + byteLength + "\0" + bytes)
   */
  async function computeGitBlobSha(bytes) {
    const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
    const combined = new Uint8Array(header.byteLength + bytes.byteLength);
    combined.set(header, 0);
    combined.set(bytes, header.byteLength);
    const hashBuf = await crypto.subtle.digest('SHA-1', combined);
    const hashArr = Array.from(new Uint8Array(hashBuf));
    return hashArr.map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function friendlyApiError(status, body, path) {
    const msg = (body && body.message) ? body.message : `HTTP ${status}`;
    if (status === 401) {
      return 'Authentication failed (401). Your GitHub token may be expired or invalid.';
    }
    if (status === 403) {
      if (/workflow/i.test(msg)) {
        return 'Permission denied (403): Updating .github/workflows/* requires "Workflows: Read and write" on your Fine-Grained Token (or "workflow" scope on a Classic Token).';
      }
      if (/rate limit/i.test(msg)) {
        return 'GitHub API rate limit reached (403). Please wait a minute and retry.';
      }
      return `Permission denied (403): Ensure your token has "Contents: Read and write" for this repository. (${msg})`;
    }
    if (status === 404) {
      return `Not found (404) at ${path}. Verify the repository exists and your token is granted access to it.`;
    }
    if (status === 409) {
      return `Conflict (409): ${msg}`;
    }
    if (status === 422) {
      if (/workflow/i.test(msg)) {
        return 'GitHub rejected .github/workflows/* update (422). Grant "Workflows: Read and write" permission to your token.';
      }
      return `Validation error (422): ${msg}`;
    }
    return `GitHub API error (${status}): ${msg}`;
  }

  async function apiRequest(token, path, options = {}, retries = 2) {
    const url = `${API_BASE}${path}`;
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'Authorization': `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    };

    for (let attempt = 0; attempt <= retries; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method: options.method || 'GET',
          headers,
          body: options.body ? JSON.stringify(options.body) : undefined,
          cache: 'no-store'
        });
      } catch (netErr) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          continue;
        }
        throw new Error('Network error: Unable to reach GitHub. Check your internet connection or queue this sync offline.');
      }

      if (res.status === 204) return null;

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (res.ok) return data;

      // Retry transient 5xx or secondary rate limits
      if ((res.status >= 500 || res.status === 429) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
        continue;
      }

      const err = new Error(friendlyApiError(res.status, data, path));
      err.status = res.status;
      err.raw = data;
      throw err;
    }
  }

  async function verifyToken(token) {
    const user = await apiRequest(token, '/user');
    return {
      login: user.login,
      name: user.name || user.login,
      avatar_url: user.avatar_url,
      html_url: user.html_url
    };
  }

  async function listRepositories(token) {
    const repos = [];
    for (let page = 1; page <= 3; page++) {
      const batch = await apiRequest(
        token,
        `/user/repos?sort=updated&direction=desc&per_page=100&page=${page}&affiliation=owner,collaborator,organization_member`
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      for (const r of batch) {
        repos.push({
          full_name: r.full_name,
          owner: r.owner.login,
          name: r.name,
          private: !!r.private,
          default_branch: r.default_branch || 'main',
          pushed_at: r.pushed_at,
          html_url: r.html_url
        });
      }
      if (batch.length < 100) break;
    }
    return repos;
  }

  async function listBranches(token, owner, repo) {
    try {
      const branches = await apiRequest(token, `/repos/${owner}/${repo}/branches?per_page=100`);
      return (branches || []).map((b) => b.name);
    } catch (err) {
      if (err.status === 404 || err.status === 409) return [];
      throw err;
    }
  }

  /**
   * Fetches the full recursive file tree for a repo/branch.
   * Handles empty repositories cleanly by returning { isEmpty: true, files: {}, ... }
   */
  async function fetchRepoTree(token, owner, repo, branch) {
    let ref;
    try {
      ref = await apiRequest(token, `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    } catch (err) {
      if (err.status === 409 || err.status === 404) {
        // Check if repository is genuinely empty
        const repoMeta = await apiRequest(token, `/repos/${owner}/${repo}`);
        if (repoMeta && repoMeta.size === 0) {
          return {
            isEmpty: true,
            commitSha: null,
            treeSha: null,
            truncated: false,
            files: {}
          };
        }
        // Branch doesn't exist yet on non-empty repo
        throw new Error(`Branch "${branch}" was not found in ${owner}/${repo}.`);
      }
      throw err;
    }

    const commitSha = ref.object.sha;
    const commit = await apiRequest(token, `/repos/${owner}/${repo}/git/commits/${commitSha}`);
    const treeSha = commit.tree.sha;
    const treeData = await apiRequest(token, `/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`);

    const files = {};
    for (const item of (treeData.tree || [])) {
      if (item.type === 'blob') {
        files[item.path] = {
          sha: item.sha,
          size: item.size || 0,
          mode: item.mode || '100644'
        };
      }
    }

    return {
      isEmpty: false,
      commitSha,
      treeSha,
      truncated: !!treeData.truncated,
      files
    };
  }

  /**
   * Computes exact diff between resolved local files and remote tree map.
   */
  async function computeDiff(resolvedFiles, remoteFilesMap, targetFolder = '', onProgress) {
    const cleanScope = targetFolder.replace(/^\/+|\/+$/g, '');
    const scopePrefix = cleanScope ? `${cleanScope}/` : '';

    const added = [];
    const modified = [];
    const unchanged = [];
    const localPathSet = new Set();

    for (let i = 0; i < resolvedFiles.length; i++) {
      const f = resolvedFiles[i];
      localPathSet.add(f.path);
      const localSha = await computeGitBlobSha(f.bytes);
      const remoteEntry = remoteFilesMap[f.path];

      if (!remoteEntry) {
        added.push({ ...f, localSha, status: 'added', selected: true });
      } else if (remoteEntry.sha !== localSha) {
        modified.push({ ...f, localSha, remoteSha: remoteEntry.sha, status: 'modified', selected: true });
      } else {
        unchanged.push({ ...f, localSha, remoteSha: remoteEntry.sha, status: 'unchanged', selected: false });
      }

      if (onProgress && (i % 15 === 0 || i === resolvedFiles.length - 1)) {
        onProgress(i + 1, resolvedFiles.length);
      }
    }

    const missing = [];
    for (const [remotePath, meta] of Object.entries(remoteFilesMap || {})) {
      if (scopePrefix && !remotePath.startsWith(scopePrefix)) continue;
      if (!localPathSet.has(remotePath)) {
        missing.push({
          path: remotePath,
          remoteSha: meta.sha,
          size: meta.size || 0,
          status: 'deleted',
          selected: false // Safe by default; toggled via "Delete missing files"
        });
      }
    }

    added.sort((a, b) => a.path.localeCompare(b.path));
    modified.sort((a, b) => a.path.localeCompare(b.path));
    missing.sort((a, b) => a.path.localeCompare(b.path));
    unchanged.sort((a, b) => a.path.localeCompare(b.path));

    return { added, modified, missing, unchanged };
  }

  /**
   * Helper: Run async tasks with bounded concurrency
   */
  async function runPool(items, concurrency, worker) {
    const results = new Array(items.length);
    let nextIdx = 0;

    async function runner() {
      while (nextIdx < items.length) {
        const current = nextIdx++;
        results[current] = await worker(items[current], current);
      }
    }

    const workers = [];
    for (let i = 0; i < Math.min(concurrency, items.length); i++) {
      workers.push(runner());
    }
    await Promise.all(workers);
    return results;
  }

  /**
   * Executes a single atomic commit updating/adding/deleting all selected files.
   * Automatically handles empty repositories.
   */
  async function commitChanges({
    token,
    owner,
    repo,
    branch,
    commitMessage,
    filesToUpload,
    pathsToDelete,
    onProgress
  }) {
    const report = (pct, text) => {
      if (onProgress) onProgress(pct, text);
    };

    report(5, `Checking latest state of ${owner}/${repo} (${branch})...`);
    let treeState = await fetchRepoTree(token, owner, repo, branch);

    // If repository is completely empty, initialize it with the first file via Contents API
    let remainingUploads = [...filesToUpload];
    if (treeState.isEmpty) {
      if (remainingUploads.length === 0) {
        throw new Error('Cannot commit to an empty repository with no files to upload.');
      }
      const firstFile = remainingUploads.shift();
      report(12, `Initializing empty repository with ${firstFile.path}...`);
      const encodedPath = firstFile.path.split('/').map(encodeURIComponent).join('/');
      const initRes = await apiRequest(token, `/repos/${owner}/${repo}/contents/${encodedPath}`, {
        method: 'PUT',
        body: {
          message: remainingUploads.length === 0 ? commitMessage : `Initialize repository (${firstFile.path})`,
          content: uint8ToBase64(firstFile.bytes),
          branch
        }
      });

      // If that was the only file, we are completely done!
      if (remainingUploads.length === 0) {
        const commitSha = initRes.commit.sha;
        report(100, 'Commit complete!');
        return {
          commitSha,
          htmlUrl: initRes.commit.html_url || `https://github.com/${owner}/${repo}/commit/${commitSha}`,
          uploadedCount: 1,
          deletedCount: 0
        };
      }

      // Now fetch the freshly created head commit & tree so the rest go in one atomic commit
      treeState = await fetchRepoTree(token, owner, repo, branch);
    }

    const totalUploads = remainingUploads.length;
    let uploadedDone = 0;

    // Step 1: Upload all added & modified files as Base64 Git blobs (concurrency = 4)
    const uploadedTreeEntries = await runPool(remainingUploads, 4, async (file) => {
      const blobRes = await apiRequest(token, `/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        body: {
          content: uint8ToBase64(file.bytes),
          encoding: 'base64'
        }
      });
      uploadedDone++;
      const pct = 15 + Math.round((uploadedDone / Math.max(1, totalUploads)) * 65);
      report(pct, `Uploading files (${uploadedDone}/${totalUploads}): ${file.path}`);
      return {
        path: file.path,
        mode: '100644',
        type: 'blob',
        sha: blobRes.sha
      };
    });

    // Step 2: Add explicit null-SHA entries for files marked for deletion
    const deleteTreeEntries = (pathsToDelete || []).map((p) => ({
      path: p,
      mode: '100644',
      type: 'blob',
      sha: null
    }));

    const treePayload = [...uploadedTreeEntries, ...deleteTreeEntries];
    if (treePayload.length === 0) {
      throw new Error('No changes selected to commit.');
    }

    // Step 3: Create new Git Tree referencing base_tree
    report(84, 'Building atomic Git tree...');
    const newTree = await apiRequest(token, `/repos/${owner}/${repo}/git/trees`, {
      method: 'POST',
      body: {
        base_tree: treeState.treeSha,
        tree: treePayload
      }
    });

    // Step 4: Create Git Commit
    report(91, 'Creating commit...');
    const newCommit = await apiRequest(token, `/repos/${owner}/${repo}/git/commits`, {
      method: 'POST',
      body: {
        message: commitMessage,
        tree: newTree.sha,
        parents: [treeState.commitSha]
      }
    });

    // Step 5: Fast-forward branch ref
    report(96, `Updating branch ${branch}...`);
    await apiRequest(token, `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: {
        sha: newCommit.sha,
        force: false
      }
    });

    report(100, 'Synced successfully!');
    return {
      commitSha: newCommit.sha,
      htmlUrl: `https://github.com/${owner}/${repo}/commit/${newCommit.sha}`,
      uploadedCount: filesToUpload.length,
      deletedCount: (pathsToDelete || []).length
    };
  }

  global.GitZipGitHub = {
    verifyToken,
    listRepositories,
    listBranches,
    fetchRepoTree,
    computeGitBlobSha,
    computeDiff,
    commitChanges
  };
})(window);
