import { readIndex } from '../../../utils/indexManager.js';
import { checkDatabaseConfig, getDatabase } from '../../../utils/databaseAdapter.js';
import { buildFileMetadataForManagement, createMetadataViewContext } from '../../../utils/metadata/metadataView.js';
import { listNativeFilesByIP } from '../../../utils/nativeFileQuery.js';

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const ip = url.searchParams.get('ip');
    if (!ip) {
        return Response.json({ error: 'Missing ip parameter' }, { status: 400 });
    }

    const start = Math.max(0, parseInt(url.searchParams.get('start'), 10) || 0);
    const count = Math.max(1, parseInt(url.searchParams.get('count'), 10) || 20);
    try {
        const db = getDatabase(env);
        const { files, total } = checkDatabaseConfig(env).usingD1
            ? await listNativeFilesByIP(db.db, ip, start, count)
            : await listKVFilesByIP(context, ip, start, count);
        const view = await createMetadataViewContext(db, env);
        const data = await Promise.all(files.map(async file => ({
            id: file.id,
            metadata: await buildFileMetadataForManagement(db, env, file.metadata, view)
        })));
        return Response.json({ data, total });
    } catch (error) {
        console.error('Failed to list files by upload IP:', error);
        return Response.json({ error: 'File list unavailable' }, { status: 503 });
    }
}

async function listKVFilesByIP(context, ip, start, count) {
    const result = await readIndex(context, { count: -1, includeSubdirFiles: true });
    if (!result.success) throw new Error(result.error);
    const matches = result.files.filter(file => file.metadata?.UploadIP === ip);
    return { files: matches.slice(start, start + count), total: matches.length };
}
