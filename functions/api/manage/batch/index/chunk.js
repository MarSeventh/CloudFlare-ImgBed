import { getIndexVersion, listRecordPage } from '../../../../utils/kvIndex.js';
import { encodeRebuildPage, rebuildError, rebuildPageKey, rebuildRoute } from '../../../../utils/indexRebuild.js';

export const onRequest = rebuildRoute('POST', async (context, db, { sessionId, chunkId, cursor }) => {
  if (!Number.isSafeInteger(chunkId) || chunkId < 0 ||
      (chunkId === 0 ? cursor !== null : typeof cursor !== 'string' || !cursor)) {
    return rebuildError('Invalid page number or cursor.');
  }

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
});
