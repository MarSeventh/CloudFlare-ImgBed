import { createRemoteD1 } from '../common/remoteD1.js';
import { dispatch } from '../common/dispatch.js';
import { withProjectHeaders } from '../../functions/utils/projectHeaders.js';

// 为 multipart 表单预留空间，同时满足 S3 非末分片至少 5 MiB 的要求。
const uploadLimits = { singleFileSize: 5 * 1024 * 1024, chunkSize: 5 * 1024 * 1024 };

function clientRequest({ request, clientIp }) {
    // 上传 IP 和封禁判断只使用平台提供的客户端地址。
    const headers = new Headers(request.headers);
    headers.set('cf-connecting-ip', clientIp || request.eo?.clientIp || 'unknown');
    // EdgeOne 的 index 入口也会接收没有尾斜杠的 WebDAV 根路径。
    const normalized = new Request(request, { headers });
    const url = new URL(request.url);
    if (url.pathname !== '/dav') return normalized;
    url.pathname = '/dav/';
    return new Request(url.href, normalized);
}

export function bindings(platformEnv) {
    const source = DEPLOYMENT_ENV ?? platformEnv;
    const img_d1 = createRemoteD1(source);
    const env = { ...source, STRICT_SECURITY_CONFIG: true, img_url: undefined, img_r2: undefined, img_d1 };
    for (const key of ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'CF_API_TOKEN', 'CF_D1_DATABASE_ID', 'CF_ACCOUNT_ID']) {
        delete env[key];
    }
    return env;
}

export async function handleRequest(event, routes, { dnsLookup, parseUploadForm, redirectLargeFile } = {}) {
    const pending = [];
    function waitUntil(task) {
        if (typeof event.waitUntil === 'function') return event.waitUntil(task);
        // Node 云函数返回后实例可能被冻结。任务还可能继续注册其他任务。
        pending.push(Promise.resolve(task).catch(() => console.error('Background task failed')));
    }

    let env;
    try {
        env = bindings(event.env);
    } catch {
        return withProjectHeaders(new Response('Check the remote database configuration', { status: 503 }));
    }
    if (dnsLookup) env.DNS_LOOKUP = dnsLookup;
    try {
        const data = {
            serverRuntime: 'edgeone', uploadLimits, imageResizing: false, parseUploadForm,
            fileSnapshot: true, redirectLargeFile,
        };
        const response = await dispatch(routes, clientRequest(event), env, data, waitUntil);
        const result = withProjectHeaders(response ?? new Response('Not Found', { status: 404 }));
        // EdgeOne 在出口将 HEAD 响应长度改成 0，额外保留上游给出的长度。
        const length = result.headers.get('Content-Length');
        if (event.request.method === 'HEAD' && result.status === 200 && length) {
            result.headers.set('X-File-Size', length);
            result.headers.append('Access-Control-Expose-Headers', 'X-File-Size');
        }
        return result;
    } catch (error) {
        const unavailable = error.message === 'Database unavailable';
        const status = unavailable ? 503 : 500;
        return withProjectHeaders(new Response(unavailable ? error.message : 'Request failed', {
            status, headers: { 'Cache-Control': 'no-store' },
        }));
    } finally {
        while (pending.length) await Promise.all(pending.splice(0));
    }
}
