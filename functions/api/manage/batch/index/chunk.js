import { rebuildError, rebuildRoute } from '../../../../utils/indexRebuild.js';

export const onRequest = rebuildRoute('POST', (db, { sessionId, chunkId, cursor }) => {
  if (!Number.isSafeInteger(chunkId) || chunkId < 0 ||
      (chunkId === 0 ? cursor !== null : typeof cursor !== 'string' || !cursor)) {
    return rebuildError('Invalid page number or cursor.');
  }

  return db.index.stagePage(sessionId, chunkId, cursor);
});
