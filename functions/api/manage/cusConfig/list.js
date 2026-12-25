import { readIndex } from '../../../utils/indexManager.js';
import { checkDatabaseConfig, getDatabase } from '../../../utils/databaseAdapter.js';
import { listNativeUploadIPs } from '../../../utils/nativeFileQuery.js';

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const start = Math.max(0, parseInt(url.searchParams.get('start'), 10) || 0);
    const count = Math.max(1, parseInt(url.searchParams.get('count'), 10) || 10);
    try {
        if (checkDatabaseConfig(env).usingD1) {
            return Response.json(await listNativeUploadIPs(getDatabase(env).db, start, count));
        }
        const result = await readIndex(context, { count: -1, includeSubdirFiles: true });
        if (!result.success) throw new Error(result.error);
        const groups = groupByIP(result.files).sort((a, b) => b.count - a.count);
        return Response.json(groups.slice(start, start + count));
    } catch (error) {
        console.error('Failed to list upload IPs:', error);
        return Response.json({ error: 'Upload IP list unavailable' }, { status: 503 });
    }
}

function groupByIP(data) {
    const groups = new Map();

    for (const item of data) {
        const ip = item.metadata?.UploadIP;
        if (!ip) continue;

        const group = groups.get(ip);
        if (group) {
            group.count++;
            continue;
        }

        groups.set(ip, {
            ip,
            address: item.metadata?.UploadAddress || '未知',
            count: 1,
        });
    }

    return Array.from(groups.values());
}

