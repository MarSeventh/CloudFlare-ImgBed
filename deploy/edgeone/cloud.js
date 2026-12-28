import { lookup } from 'node:dns/promises';
import { routes } from 'imgbed:routes';
import { bindings, handleRequest } from './runtime.js';
import { parseFormData } from '@remix-run/form-data-parser';
import { runMaintenanceJob } from '../../functions/utils/maintenanceService.js';

function resolveHost(hostname) {
    return lookup(hostname, { all: true, verbatim: true });
}

// 云函数的 Node 20 无法解析 PowerShell 的 -Form。文件大小沿用平台限制，避免解析器默认的 2 MiB 上限。
function parseUploadForm(request) {
    return parseFormData(request, { maxFileSize: Infinity });
}

export function cloud(event) {
    return handleRequest(event, routes, { dnsLookup: resolveHost, parseUploadForm });
}

// 云函数响应上限 6 MB，为二进制编码和响应头留出余量。
const maxFileBytes = 4 * 1024 * 1024;

function streamRedirect(url) {
    const location = url.pathname.replace(/^\/file\//, '/file-stream/') + url.search;
    return new Response(null, {
        status: 307, headers: { Location: location, 'Cache-Control': 'no-store' },
    });
}

function redirectLargeFile(url, metadata) {
    const bytes = Number(metadata.FileSizeBytes) || Number(metadata.FileSize) * 1024 * 1024;
    if (bytes > maxFileBytes || (!bytes && metadata.IsChunked)) return streamRedirect(url);
}

export async function cloudFile(event) {
    const head = event.request.method === 'HEAD';
    const response = await handleRequest(event, routes, {
        dnsLookup: resolveHost, redirectLargeFile: head ? undefined : redirectLargeFile,
    });
    // 旧记录的大小可能缺失或不准确，返回前再检查一次上游声明的长度。
    if (response.body && Number(response.headers.get('Content-Length')) > maxFileBytes) {
        await response.body.cancel();
        return streamRedirect(new URL(event.request.url));
    }
    return response;
}

export async function maintenance({ request, env }) {
    if (!MAINTENANCE_TOKEN) return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const payload = await request.json().catch(() => null);
    if (payload?.token !== MAINTENANCE_TOKEN) return new Response(null, { status: 403 });
    try {
        const result = await runMaintenanceJob(bindings(env), 'edgeone');
        return Response.json(result);
    } catch {
        return new Response('Maintenance failed', { status: 503 });
    }
}
