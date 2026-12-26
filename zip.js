/**
 * Zero-dependency offline ZIP parser using the native Compression Streams API
 * (DecompressionStream 'deflate-raw', supported natively on iOS Safari 16.4+).
 * Reads the Central Directory so streaming ZIPs with data descriptors work reliably.
 */
(function (global) {
  'use strict';

  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LFH_SIG = 0x04034b50;

  const IGNORED_NAMES = new Set([
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
    'Icon\r'
  ]);

  function normalizePath(rawPath) {
    return String(rawPath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/');
  }

  function isIgnoredPath(path) {
    if (!path || path.endsWith('/')) return true;
    const parts = path.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..') return true;
      if (part === '__MACOSX' || part === '.git') return true;
      if (part.startsWith('._')) return true;
      if (IGNORED_NAMES.has(part)) return true;
    }
    return false;
  }

  async function inflateRaw(compressedBytes) {
    if (!compressedBytes || compressedBytes.byteLength === 0) {
      return new Uint8Array(0);
    }
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Your browser does not support native ZIP decompression (requires iOS 16.4+ Safari or modern Chrome/Edge).');
    }
    const stream = new Blob([compressedBytes])
      .stream()
      .pipeThrough(new DecompressionStream('deflate-raw'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }

  function findEOCD(view) {
    const minOffset = Math.max(0, view.byteLength - 65557);
    for (let i = view.byteLength - 22; i >= minOffset; i--) {
      if (view.getUint32(i, true) === EOCD_SIG) {
        const commentLen = view.getUint16(i + 20, true);
        if (i + 22 + commentLen === view.byteLength) {
          return i;
        }
      }
    }
    return -1;
  }

  /**
   * Extract all non-junk files from a File/Blob ZIP archive.
   * Returns { files: [{ rawPath, bytes, size }], skippedCount, totalEntries }
   */
  async function extractZipFile(file, onProgress) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);

    const eocdOffset = findEOCD(view);
    if (eocdOffset < 0) {
      throw new Error('Invalid ZIP file: End of Central Directory record not found.');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    if (cdOffset === 0xFFFFFFFF || totalEntries === 0xFFFF) {
      throw new Error('ZIP64 archives larger than 4 GB are not supported in browser.');
    }

    const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
    const extracted = [];
    const seenPaths = new Set();
    let skippedCount = 0;
    let offset = cdOffset;
    const cdEnd = cdOffset + cdSize;

    for (let idx = 0; idx < totalEntries && offset < cdEnd; idx++) {
      if (view.getUint32(offset, true) !== CD_SIG) {
        throw new Error('Corrupted ZIP Central Directory header.');
      }

      const flags = view.getUint16(offset + 8, true);
      const method = view.getUint16(offset + 10, true);
      const compSize = view.getUint32(offset + 20, true);
      const uncompSize = view.getUint32(offset + 24, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);

      const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLen);
      const rawName = utf8Decoder.decode(nameBytes);
      const normPath = normalizePath(rawName);

      offset += 46 + nameLen + extraLen + commentLen;

      if (rawName.endsWith('/') || isIgnoredPath(normPath)) {
        if (!rawName.endsWith('/')) skippedCount++;
        continue;
      }

      if (flags & 0x01) {
        throw new Error(`Encrypted ZIP entry is not supported: ${normPath}`);
      }

      if (view.getUint32(localHeaderOffset, true) !== LFH_SIG) {
        throw new Error(`Invalid local file header for: ${normPath}`);
      }

      const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const compressedSlice = bytes.subarray(dataStart, dataStart + compSize);

      let fileBytes;
      if (uncompSize === 0 && compSize === 0) {
        fileBytes = new Uint8Array(0);
      } else if (method === 0) {
        fileBytes = compressedSlice.slice();
      } else if (method === 8) {
        fileBytes = uncompSize === 0 ? new Uint8Array(0) : await inflateRaw(compressedSlice);
      } else {
        throw new Error(`Unsupported ZIP compression method (${method}) for: ${normPath}`);
      }

      // Deduplicate if archive contains duplicate entries (latest wins)
      if (seenPaths.has(normPath)) {
        const prevIdx = extracted.findIndex((x) => x.rawPath === normPath);
        if (prevIdx >= 0) extracted.splice(prevIdx, 1);
      }
      seenPaths.add(normPath);

      extracted.push({
        rawPath: normPath,
        bytes: fileBytes,
        size: fileBytes.byteLength
      });

      if (onProgress && (idx % 10 === 0 || idx === totalEntries - 1)) {
        onProgress(idx + 1, totalEntries, normPath);
      }
    }

    return { files: extracted, skippedCount, totalEntries };
  }

  /**
   * Read files from an <input webkitdirectory> or multi-file <input type="file">
   */
  async function extractFileList(fileList, onProgress) {
    const arr = Array.from(fileList || []);
    const extracted = [];
    let skippedCount = 0;

    for (let i = 0; i < arr.length; i++) {
      const f = arr[i];
      const rawPath = normalizePath(f.webkitRelativePath || f.name);
      if (isIgnoredPath(rawPath)) {
        skippedCount++;
        continue;
      }
      const buf = await f.arrayBuffer();
      const fileBytes = new Uint8Array(buf);
      extracted.push({
        rawPath,
        bytes: fileBytes,
        size: fileBytes.byteLength
      });
      if (onProgress && (i % 10 === 0 || i === arr.length - 1)) {
        onProgress(i + 1, arr.length, rawPath);
      }
    }

    return { files: extracted, skippedCount, totalEntries: arr.length };
  }

  /**
   * Detects if all files share a single top-level wrapper folder (e.g. "my-repo-main/...")
   * Returns wrapper folder name or null.
   */
  function detectSingleRootFolder(files) {
    if (!files || files.length === 0) return null;
    let candidate = null;
    for (const f of files) {
      const idx = f.rawPath.indexOf('/');
      if (idx <= 0) return null; // A file sits directly at root
      const top = f.rawPath.slice(0, idx);
      if (candidate === null) {
        candidate = top;
      } else if (candidate !== top) {
        return null;
      }
    }
    return candidate;
  }

  /**
   * Maps raw paths using stripRoot and optional targetFolder prefix.
   */
  function resolveTargetPaths(files, { stripRoot = false, rootFolder = null, targetFolder = '' } = {}) {
    const cleanTarget = normalizePath(targetFolder).replace(/\/+$/, '');
    return files.map((f) => {
      let rel = f.rawPath;
      if (stripRoot && rootFolder && rel.startsWith(rootFolder + '/')) {
        rel = rel.slice(rootFolder.length + 1);
      }
      const finalPath = cleanTarget ? `${cleanTarget}/${rel}` : rel;
      return {
        ...f,
        path: finalPath
      };
    });
  }

  global.GitZipArchive = {
    extractZipFile,
    extractFileList,
    detectSingleRootFolder,
    resolveTargetPaths,
    normalizePath
  };
})(window);
