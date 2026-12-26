import { rebuildError, rebuildRoute } from '../../../../utils/indexRebuild.js';

export const onRequest = rebuildRoute('POST', async (db, { sessionId, totalChunks, totalFiles }) => {
  // 空库也应有一页 list 结果，不能凭客户端提交的 0 清空现有索引。
  if (!Number.isSafeInteger(totalChunks) || totalChunks < 1 ||
      !Number.isSafeInteger(totalFiles) || totalFiles < 0) {
    return rebuildError('Invalid page or file count.');
  }

  const result = await db.index.finalize(sessionId, totalChunks, totalFiles);
  if (result.code === 'INCOMPLETE') return rebuildError(result.error, 409, result.code);
  if (result.conflict) return rebuildError(result.error, 409, 'INDEX_CHANGED');
  if (!result.success) return rebuildError(result.error, 500);
  return { indexedCount: result.indexedCount, lastUpdated: result.lastUpdated };
});
