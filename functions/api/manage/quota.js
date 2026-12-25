import { getIndexMeta } from '../../utils/indexManager.js';

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request } = context;

    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== 'GET' && request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: corsHeaders });
    }

    const refresh = request.method === 'POST';
    const headers = { 'Content-Type': 'application/json', ...corsHeaders };
    try {
        const meta = refresh ? await getIndexMeta(context, { refresh: true }) : await getIndexMeta(context);
        if (!meta.success || !meta.channelStats) {
            return new Response(JSON.stringify({
                success: false, error: meta.error || 'Quota statistics unavailable',
            }), { status: 503, headers });
        }

        const { channelStats, totalCount, totalSizeMB, lastUpdated } = meta;
        // 保留查询与手动刷新各自的响应字段。
        const stats = refresh
            ? { channelStats, totalUniqueFiles: totalCount, message: 'Quota recalculated successfully' }
            : { quotaStats: channelStats, lastUpdated };
        return new Response(JSON.stringify({
            success: true, totalSizeMB, totalCount, ...stats,
        }), { headers });
    } catch (error) {
        console.error('Failed to read quota statistics:', error);
        return new Response(JSON.stringify({
            success: false, error: 'Quota statistics unavailable',
        }), { status: 500, headers });
    }
}
