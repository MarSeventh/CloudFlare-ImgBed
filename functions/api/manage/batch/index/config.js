import { rebuildRoute } from '../../../../utils/indexRebuild.js';

export const onRequest = rebuildRoute('GET', db => ({
  databaseType: db.type,
  sessionId: crypto.randomUUID(),
}));
