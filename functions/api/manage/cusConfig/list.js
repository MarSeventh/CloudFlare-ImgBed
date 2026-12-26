import { getDatabase } from '../../../utils/databaseAdapter.js';

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const start = Math.max(0, parseInt(url.searchParams.get('start'), 10) || 0);
    const count = Math.max(1, parseInt(url.searchParams.get('count'), 10) || 10);
    try {
        const db = getDatabase(env, context);
        return Response.json(await db.listUploadIPs(start, count));
    } catch (error) {
        console.error('Failed to list upload IPs:', error);
        return Response.json({ error: 'Upload IP list unavailable' }, { status: 503 });
    }
}
