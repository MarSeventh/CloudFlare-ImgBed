import { createMoveBatch, moveFile } from '../../../utils/fileMove.js';
import { purgeCFCache, purgeRandomFileListCache, purgePublicFileListCache } from "../../../utils/purgeCache";
import { getDatabase } from '../../../utils/databaseAdapter.js';
import { isFileId } from '../../../utils/fileId.js';
import { sanitizeUploadFolder } from "../../../upload/uploadTools.js";
import { buildFileMetadataForManagement } from "../../../utils/metadata/metadataView.js";

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env, params, waitUntil } = context;

    // OPTIONS 预检请求
    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: corsHeaders,
        });
    }

    // 仅允许 POST 方法
    if (request.method !== 'POST') {
        return new Response(JSON.stringify({
            success: false,
            message: 'Method not allowed. Use POST.',
        }), {
            status: 405,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
    }

    try {
        // 从 params.path 解析 fileId（需要 decodeURIComponent 处理中文等特殊字符）
        const fileId = decodeURIComponent(params.path).split(',').join('/');

        if (!isFileId(fileId)) {
            return new Response(JSON.stringify({
                success: false,
                message: 'File ID is required.',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 解析请求体
        let body;
        try {
            body = await request.json();
        } catch (e) {
            return new Response(JSON.stringify({
                success: false,
                message: 'Invalid request body. Expected JSON.',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 验证请求体中包含 newFileId
        if (!body || typeof body.newFileId !== 'string' || !body.newFileId.trim()) {
            return new Response(JSON.stringify({
                success: false,
                message: 'newFileId is required and must be a non-empty string.',
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
        }

        // 路径安全处理
        const newFileId = sanitizeUploadFolder(body.newFileId.trim());

        const url = new URL(request.url);
        const db = getDatabase(env);

        if (!isFileId(newFileId)) {
            return Response.json({ success: false, message: 'Invalid file ID.' }, { status: 400, headers: corsHeaders });
        }

        const batch = createMoveBatch(db, env, { remaining: 45 }, 1);
        const { error, metadata, cleanupPending } = await moveFile(batch, fileId, newFileId);
        if (error) {
            const [status, message] = {
                MISSING: [404, 'File not found.'],
                CONFLICT: [409, '目标文件名已存在或源文件已变更'],
                UNSUPPORTED: [400, '旧版 Telegram/Telegraph 渠道不支持重命名'],
            }[error] ?? [500, 'Rename failed.'];
            return Response.json({ success: false, message }, { status, headers: corsHeaders });
        }
        waitUntil(batch.moves.flush());

        // 清除 CDN 缓存
        const cdnUrl = `https://${url.hostname}/file/${fileId}`;
        await purgeCFCache(env, cdnUrl);

        // 清除 api/randomFileList 等 API 缓存
        const normalizedFolder = fileId.split('/').slice(0, -1).join('/');
        const normalizedDist = newFileId.split('/').slice(0, -1).join('/');
        await purgeRandomFileListCache(url.origin, normalizedFolder, normalizedDist);
        await purgePublicFileListCache(url.origin, normalizedFolder, normalizedDist);

        return new Response(JSON.stringify({
            success: true,
            newFileId,
            cleanupPending,
            metadata: await buildFileMetadataForManagement(db, env, metadata),
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });

    } catch (error) {
        console.error('Error renaming file:', error);
        return new Response(JSON.stringify({
            success: false,
            message: error.message || 'Internal server error.',
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
    }
}
