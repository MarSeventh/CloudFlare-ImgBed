import { fetchOthersConfig } from "../utils/sysConfig";
import { getDatabase } from '../utils/databaseAdapter.js';
import { detectDevice, resolveOrientation, addClientHintsHeaders } from "./adaptive.js";

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env } = context;
    const requestUrl = new URL(request.url);

    // 处理 OPTIONS 预检请求
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders });
    }

    // 读取其他设置
    const { randomImageAPI } = await fetchOthersConfig(env);
    const { enabled, allowedDir } = randomImageAPI;

    // 检查是否启用了随机图功能
    if (enabled != true) {
        return new Response(JSON.stringify({ error: "Random is disabled" }), { status: 403, headers: corsHeaders });
    }

    const normalizeDir = value => value.replace(/^\/+/, '').replace(/\/{2,}/g, '/').replace(/\/$/, '');
    const dir = normalizeDir(requestUrl.searchParams.get('dir') || '');
    const dirAllowed = allowedDir.split(',').some(value => {
        const allowed = normalizeDir(value.trim());
        return !allowed || dir === allowed || dir.startsWith(allowed + '/');
    });
    if (!dirAllowed) {
        return new Response(JSON.stringify({ error: "Directory not allowed" }), { status: 403, headers: corsHeaders });
    }

    // 省略 content 时默认取图片，显式传入空值时不限类型。
    const content = (requestUrl.searchParams.get('content') ?? 'image').split(',');
    const requested = requestUrl.searchParams.get('orientation');
    const auto = requested === 'auto';
    const orientation = auto ? resolveOrientation(detectDevice(request)) : requested;
    let fileId;
    try {
        fileId = await getDatabase(env, context).pickRandomFile({
            directory: dir, recursive: true, content, auto,
            orientation: ['landscape', 'portrait', 'square'].includes(orientation) ? orientation : '',
            cache: caches.default,
            cacheKey: `${requestUrl.origin}/api/randomFileList?dir=${encodeURIComponent(dir)}`
        });
    } catch (error) {
        console.error('Error selecting a random file:', error);
        return Response.json({ error: 'File list unavailable' }, {
            status: 503, headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
        });
    }

    // 构建响应头：添加 CORS 跨域响应头，自适应模式下添加 Client Hints 协商头
    const responseHeaders = new Headers(corsHeaders);
    if (auto) {
        addClientHintsHeaders(responseHeaders);
    }

    if (!fileId) return new Response('{}', { headers: responseHeaders });

    const path = '/file/' + fileId;
    const type = requestUrl.searchParams.get('type');
    if (type === 'img') {
        const image = await fetch(requestUrl.origin + path);
        if (!image.ok) {
            responseHeaders.set('Cache-Control', 'no-store');
            responseHeaders.set('Content-Type', 'text/plain; charset=utf-8');
            return new Response(image.body, { status: image.status, headers: responseHeaders });
        }
        const length = image.headers.get('Content-Length');
        if (length && !image.headers.has('Content-Encoding')) responseHeaders.set('Content-Length', length);
        responseHeaders.set('Content-Type', image.headers.get('content-type') || 'image/jpeg');
        return new Response(image.body, { headers: responseHeaders });
    }
    const url = type === 'url' ? requestUrl.origin + path : path;
    const body = requestUrl.searchParams.get('form') === 'text' ? url : JSON.stringify({ url });
    return new Response(body, { headers: responseHeaders });
}
