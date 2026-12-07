/**
 * 本地模拟前端资源 CDN 静态服务器（仅用于开发联调）
 *
 * 托管 ./frontend-dist 目录并附带跨域 CORS 响应头，配合本地 Pages 开发变量
 * ASSET_CDN_DEV_BASE=http://127.0.0.1:9000 验证未发布的前端构建产物。
 */

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(__dirname, '../../frontend-dist');
const HOST = process.env.ASSET_CDN_MOCK_HOST || '127.0.0.1';
const PORT = Number(process.env.ASSET_CDN_MOCK_PORT || 9000);

const MIME_TYPES = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
};

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Cache-Control': 'no-store',
};

function resolveAssetPath(urlPath) {
    let decoded;
    try {
        decoded = decodeURIComponent(urlPath);
    } catch {
        return null;
    }
    const stripped = decoded.replace(/^\/+/, '');
    if (!stripped || stripped.startsWith('.') || stripped.includes('\0')) {
        return null;
    }
    const candidate = resolve(DIST_DIR, stripped);
    const rel = relative(DIST_DIR, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        return null;
    }
    // 禁止访问 HTML 入口与内部清单，模拟仅托管静态资源的 CDN。
    if (/(?:^|[\\/])(?:\.|index\.html$|_headers$)/i.test(rel)) {
        return null;
    }
    return candidate;
}

const server = createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, CORS_HEADERS);
        res.end('Method Not Allowed');
        return;
    }

    const { pathname } = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const filePath = resolveAssetPath(pathname);
    if (!filePath) {
        res.writeHead(404, CORS_HEADERS);
        res.end('Not Found');
        return;
    }

    try {
        const info = await stat(filePath);
        if (!info.isFile()) {
            res.writeHead(404, CORS_HEADERS);
            res.end('Not Found');
            return;
        }
        const ext = extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
            ...CORS_HEADERS,
            'Content-Type': contentType,
            'Content-Length': info.size,
        });
        console.log(`[mock-cdn] 200 ${method} ${pathname}`);
        if (method === 'HEAD') {
            res.end();
            return;
        }
        createReadStream(filePath).pipe(res);
    } catch {
        console.log(`[mock-cdn] 404 ${method} ${pathname}`);
        res.writeHead(404, CORS_HEADERS);
        res.end('Not Found');
    }
});

server.listen(PORT, HOST, () => {
    console.log(`[mock-cdn] Serving ${join('frontend-dist')} at http://${HOST}:${PORT}`);
});
