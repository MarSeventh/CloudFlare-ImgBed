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
