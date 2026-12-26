/**
 * Local persistence layer:
 * - localStorage for GitHub token, user profile, last selected repo/branch, and settings (no PIN required)
 * - IndexedDB for offline repository tree cache, queued offline syncs (binary payloads), and commit history
 */
(function (global) {
  'use strict';

  const DB_NAME = 'GitZipSyncDB';
  const DB_VERSION = 1;
  const KEYS = {
    TOKEN: 'gitzip_token',
    USER: 'gitzip_user',
    REPOS: 'gitzip_repos_cache',
    PREFS: 'gitzip_prefs'
  };

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('trees')) {
          db.createObjectStore('trees', { keyPath: 'id' }); // `${owner}/${repo}@${branch}`
        }
        if (!db.objectStoreNames.contains('queue')) {
          db.createObjectStore('queue', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('history')) {
          db.createObjectStore('history', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function idbPut(storeName, value) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbGet(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGetAll(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbDelete(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbClear(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  const Storage = {
    getToken() {
      return localStorage.getItem(KEYS.TOKEN) || '';
    },
    setToken(token) {
      if (token) localStorage.setItem(KEYS.TOKEN, token.trim());
      else localStorage.removeItem(KEYS.TOKEN);
    },
    getUser() {
      try {
        return JSON.parse(localStorage.getItem(KEYS.USER) || 'null');
      } catch {
        return null;
      }
    },
    setUser(user) {
      if (user) localStorage.setItem(KEYS.USER, JSON.stringify(user));
      else localStorage.removeItem(KEYS.USER);
    },
    getCachedRepos() {
      try {
        return JSON.parse(localStorage.getItem(KEYS.REPOS) || '[]');
      } catch {
        return [];
      }
    },
    setCachedRepos(repos) {
      localStorage.setItem(KEYS.REPOS, JSON.stringify(repos || []));
    },
    getPrefs() {
      try {
        return JSON.parse(localStorage.getItem(KEYS.PREFS) || '{}');
      } catch {
        return {};
      }
    },
    savePrefs(patch) {
      const cur = Storage.getPrefs();
      localStorage.setItem(KEYS.PREFS, JSON.stringify({ ...cur, ...patch }));
    },
    signOut() {
      localStorage.removeItem(KEYS.TOKEN);
      localStorage.removeItem(KEYS.USER);
      localStorage.removeItem(KEYS.REPOS);
    },

    // Offline Repo Tree Cache
    async saveTreeCache(owner, repo, branch, data) {
      return idbPut('trees', {
        id: `${owner}/${repo}@${branch}`,
        owner,
        repo,
        branch,
        cachedAt: Date.now(),
        ...data
      });
    },
    async getTreeCache(owner, repo, branch) {
      return idbGet('trees', `${owner}/${repo}@${branch}`);
    },

    // Offline Sync Queue
    async addQueueItem(item) {
      return idbPut('queue', item);
    },
    async getQueueItems() {
      const items = await idbGetAll('queue');
      return items.sort((a, b) => b.createdAt - a.createdAt);
    },
    async deleteQueueItem(id) {
      return idbDelete('queue', id);
    },

    // Commit History
    async addHistoryItem(item) {
      return idbPut('history', item);
    },
    async getHistoryItems() {
      const items = await idbGetAll('history');
      return items.sort((a, b) => b.timestamp - a.timestamp);
    },
    async clearHistory() {
      return idbClear('history');
    }
  };

  global.GitZipStorage = Storage;
})(window);
