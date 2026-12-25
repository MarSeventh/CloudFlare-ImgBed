import { checkDatabaseConfig, getDatabase } from './databaseAdapter.js';
import { newestFirst } from './kvIndex.js';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store',
};

export function rebuildPageKey(sessionId, chunkId) {
  return `manage@index@rebuild@${sessionId}@${chunkId}`;
}

// 临时页首行保留排序、目录和容量统计需要的字段。其余每行是一条完整的 JSON，
// 字符串内的换行由 JSON.stringify 转义，发布分块时可直接复用这些行。
export function encodeRebuildPage(page, files) {
  files.sort(newestFirst);
  const rows = files.map(({ id, metadata }) => [
    id, metadata.TimeStamp, metadata.Directory, metadata.Channel, metadata.ChannelName, metadata.FileSize
  ]);
  const lines = [JSON.stringify({ ...page, rows })];
  for (const file of files) lines.push(JSON.stringify(file));
  return lines.join('\n');
}

export function decodeRebuildPage(value) {
  if (!value) return null;
  const lines = value.split('\n');
  const { rows, ...page } = JSON.parse(lines[0]);
  if (!rows || rows.length !== lines.length - 1) return null;
  const files = rows.map(([id, TimeStamp, Directory, Channel, ChannelName, FileSize], i) => ({
    id, metadata: { TimeStamp, Directory, Channel, ChannelName, FileSize }, encoded: lines[i + 1],
  }));
  return { ...page, files };
}

export function rebuildError(error, status = 400, code) {
  return Response.json({ success: false, error, code }, { status, headers });
}

export function rebuildRoute(method, handler) {
  return async (context) => {
    const { request, env } = context;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== method) return rebuildError('Method not allowed', 405);
    if (!checkDatabaseConfig(env).usingKV) {
      return rebuildError('Index rebuild is only available for KV.', 409, 'UNSUPPORTED');
    }

    let body;
    if (method === 'POST') {
      body = await request.json().catch(() => null);
      // 旧版客户端会上传文件列表，不能把这类请求当成首个分页请求。
      if (body?.data || !/^[a-f0-9-]{36}$/.test(body?.sessionId)) {
        return rebuildError('Refresh the page before rebuilding the index.', 400, 'REFRESH_REQUIRED');
      }
    }

    try {
      const result = await handler(context, getDatabase(env), body);
      return result instanceof Response ? result : Response.json({ success: true, ...result }, { headers });
    } catch (error) {
      console.error('Index rebuild failed:', error);
      return rebuildError('Index rebuild failed.', 500);
    }
  };
}
