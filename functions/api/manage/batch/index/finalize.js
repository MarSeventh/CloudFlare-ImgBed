import { publishRebuiltIndex } from '../../../../utils/indexManager.js';
import { decodeRebuildPage, rebuildError, rebuildPageKey, rebuildRoute } from '../../../../utils/indexRebuild.js';

export const onRequest = rebuildRoute('POST', async (context, db, { sessionId, totalChunks, totalFiles }) => {
  // 空库也应有一页 list 结果，不能凭客户端提交的 0 清空现有索引。
  if (!Number.isSafeInteger(totalChunks) || totalChunks < 1 ||
      !Number.isSafeInteger(totalFiles) || totalFiles < 0) {
    return rebuildError('Invalid page or file count.');
  }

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
        return rebuildError('Incomplete index scan.', 409, 'INCOMPLETE');
      }
      for (const file of page.files) {
        if (seen.has(file.id)) return rebuildError('Overlapping index pages.', 409, 'INCOMPLETE');
        seen.add(file.id);
      }
      if (!snapshot) snapshot = { startedAt: page.startedAt, baseVersion: page.baseVersion };
      files.push(...page.files);
      cursor = page.nextCursor;
    }
  }

  if (cursor !== null || files.length !== totalFiles) {
    return rebuildError('Incomplete index scan.', 409, 'INCOMPLETE');
  }

  const result = await publishRebuiltIndex(context, files, snapshot);
  if (result.conflict) return rebuildError(result.error, 409, 'INDEX_CHANGED');
  if (!result.success) return rebuildError(result.error, 500);
  return { indexedCount: result.indexedCount, lastUpdated: result.lastUpdated };
});
