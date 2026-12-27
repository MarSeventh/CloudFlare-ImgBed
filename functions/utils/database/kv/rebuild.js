import { getIndexVersion, listRecordPage, newestFirst } from './snapshot.js';

function rebuildPageKey(sessionId, chunkId) {
  return `manage@index@rebuild@${sessionId}@${chunkId}`;
}

// 临时页首行保留排序、目录和容量统计需要的字段。其余每行是一条完整的 JSON，
// 字符串内的换行由 JSON.stringify 转义，发布分块时可直接复用这些行。
function encodeRebuildPage(page, files) {
  files.sort(newestFirst);
  const rows = files.map(({ id, metadata }) => [
    id, metadata.TimeStamp, metadata.Directory, metadata.Channel, metadata.ChannelName, metadata.FileSize, metadata.FileSizeBytes
  ]);
  const lines = [JSON.stringify({ ...page, rows })];
  for (const file of files) lines.push(JSON.stringify(file));
  return lines.join('\n');
}

function decodeRebuildPage(value) {
  if (!value) return null;
  const lines = value.split('\n');
  const { rows, ...page } = JSON.parse(lines[0]);
  if (!rows || rows.length !== lines.length - 1) return null;
  const files = rows.map(([id, TimeStamp, Directory, Channel, ChannelName, FileSize, FileSizeBytes], i) => ({
    id, metadata: { TimeStamp, Directory, Channel, ChannelName, FileSize, FileSizeBytes }, encoded: lines[i + 1],
  }));
  return { ...page, files };
}

export async function stagePage(db, sessionId, chunkId, cursor) {
  const snapshot = {};
  if (chunkId === 0) {
    snapshot.startedAt = Date.now();
    snapshot.baseVersion = await getIndexVersion(db);
  }

  const { files, nextCursor } = await listRecordPage(db, '', cursor);
  const page = encodeRebuildPage({ ...snapshot, cursor, nextCursor }, files);

  // 每页只写一次，重建成功或中途取消都由 KV 自动清理临时数据。
  await db.put(rebuildPageKey(sessionId, chunkId), page, { expirationTtl: 3600 });
  return { storedCount: files.length, nextCursor };
}

export async function collectPages(db, sessionId, totalChunks, totalFiles) {
  const files = [];
  const seen = new Set();
  let cursor = null;
  let snapshot;
  // 限制同时读取的页数，避免一次加载所有分页的原始 JSON。
  const batchSize = 4;
  for (let start = 0; start < totalChunks; start += batchSize) {
    const count = Math.min(batchSize, totalChunks - start);
    const pages = await Promise.all(Array.from({ length: count }, async (_, offset) => {
      const raw = await db.get(rebuildPageKey(sessionId, start + offset));
      return decodeRebuildPage(raw);
    }));

    for (const page of pages) {
      if (!page || page.cursor !== cursor || (snapshot && cursor === null)) {
        return { success: false, error: 'Incomplete index scan.', code: 'INCOMPLETE' };
      }
      for (const file of page.files) {
        if (seen.has(file.id)) return { success: false, error: 'Overlapping index pages.', code: 'INCOMPLETE' };
        seen.add(file.id);
      }
      if (!snapshot) snapshot = { startedAt: page.startedAt, baseVersion: page.baseVersion };
      files.push(...page.files);
      cursor = page.nextCursor;
    }
  }

  if (cursor !== null || files.length !== totalFiles) {
    return { success: false, error: 'Incomplete index scan.', code: 'INCOMPLETE' };
  }

  return { files, snapshot };
}
