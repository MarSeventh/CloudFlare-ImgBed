import { lookup } from 'node:dns/promises';
import { routes } from 'imgbed:routes';
import { bindings, handleRequest } from './runtime.js';
import { prepareUploadForm } from '../server/uploadForm.js';
import { runMaintenanceJob } from '../../functions/utils/maintenanceService.js';

function resolveHost(hostname) {
    return lookup(hostname, { all: true, verbatim: true });
}

export function cloud(event) {
    return handleRequest(event, routes, { dnsLookup: resolveHost, prepareUploadForm });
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
