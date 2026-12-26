# GitZip Sync — Offline-First iPhone PWA for GitHub

Sync local `.zip` archives, folders, or individual files from your iPhone straight to any GitHub repository in a **single atomic commit** — with zero build step and zero external CDN dependencies.

## Features
- **Zero-Dependency Native ZIP Extraction:** Uses the browser's built-in `DecompressionStream('deflate-raw')` (iOS 16.4+ Safari), so it works 100% offline.
- **Exact Git SHA-1 Diffing:** Computes true Git blob SHA-1 hashes on your phone and uploads *only* added or modified files.
- **Smart Relevant-Folder Matching:** Automatically detects single wrapper folders inside ZIP files. If that folder name already exists in your repo (e.g., `src/`), it keeps the folder path intact so it updates that exact folder; otherwise it strips the wrapper so files land cleanly at the repository root (or your chosen Target Folder).
- **Atomic Single Commit:** Uses the GitHub Git Data API (`blobs` -> `trees` -> `commits` -> `refs`) so all updates and optional deletions land in one clean commit, including empty repository initialization.
- **Offline Queue & Tree Cache:** Caches repo file trees in IndexedDB so you can extract a ZIP, review diffs, and queue commits completely offline, then push once back online.

## Quick Setup (GitHub Pages)
1. Create a new GitHub repository (e.g., `gitzip-sync`).
2. Upload all files from this archive to the root of the `main` branch.
3. Go to **Settings -> Pages -> Build and deployment**:
   - **Source:** Deploy from a branch
   - **Branch:** `main` / `/ (root)` -> **Save**.
4. Open your live URL (`https://<your-username>.github.io/gitzip-sync/`) in **iPhone Safari**.
5. Tap **Share -> Add to Home Screen**.

## Create Your GitHub Token (No PIN Needed)
1. On GitHub, open **Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens -> Generate new token**.
2. Choose an expiration and select **Only select repositories** (or All repositories).
3. Under **Repository permissions**, set:
   - **Contents:** `Read and write`
   - **Workflows:** `Read and write` *(only needed if your ZIPs include `.github/workflows/*.yml`)*
4. Copy the token and paste it into **GitZip Sync**.
