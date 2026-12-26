import { rebuildRoute } from '../../../../utils/indexRebuild.js';

export const onRequest = rebuildRoute('GET', () => ({
  databaseType: 'kv',
  sessionId: crypto.randomUUID(),
}));
