/**
 * 公开文件列表 API
 * 按公开浏览配置返回允许访问的目录和文件
 */
import { fetchOthersConfig } from "../../utils/sysConfig";
import { getDatabase } from '../../utils/databaseAdapter.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
};

function isAllowedDirectory(dir, allowedDirs) {
    const path = dir.replace(/^\/+|\/+$/g, '');
    return !allowedDirs.length || allowedDirs.some(value => {
        const allowed = value.replace(/^\/+|\/+$/g, '');
        return !allowed || allowed === '*' || path === allowed || path.startsWith(allowed + '/');
    });
}

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    if (request.method !== 'GET') {
        return Response.json({ error: 'Method not allowed' }, { status: 405, headers: corsHeaders });
    }

    try {
        const { publicBrowse } = await fetchOthersConfig(env);
        if (!publicBrowse?.enabled) {
            return Response.json({ error: 'Public browse is disabled' }, { status: 403, headers: corsHeaders });
        }

        const allowedDirs = (publicBrowse.allowedDir || '').split(',').map(dir => dir.trim()).filter(Boolean);
        const params = url.searchParams;
        const dir = (params.get('dir') || '').replace(/\.\./g, '_').replace(/\\/g, '/')
            .replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '');
        if (!isAllowedDirectory(dir, allowedDirs)) {
            return Response.json({ error: 'Directory not allowed' }, { status: 403, headers: corsHeaders });
        }

        const search = (params.get('search') || '').trim().toLowerCase();
        const recursive = params.get('recursive') === 'true';
        const type = params.get('type') || '';
        const start = parseInt(params.get('start'), 10) || 0;
        const count = parseInt(params.get('count'), 10) || 50;
        const page = await getDatabase(env, context).listPublicFiles({
            directory: dir ? dir + '/' : '', recursive, search, type, start, count,
            cache: caches.default,
            cacheKey: `${url.origin}/api/publicFileList?dir=${encodeURIComponent(dir)}&recursive=${recursive}`
        });
        const files = page.files.map(({ id, metadata }) => ({ name: id, metadata }));
        return Response.json({
            files,
            directories: page.directories.filter(subDir => isAllowedDirectory(subDir, allowedDirs)),
            totalCount: page.totalCount,
            fileCount: page.fileCount,
            returnedCount: files.length,
            allowedDirs,
            fromCache: page.fromCache,
        }, { headers: corsHeaders });
    } catch (error) {
        console.error('Error in public list API:', error);
        return Response.json({ error: 'File list unavailable' }, {
            status: 503, headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
        });
    }
}
