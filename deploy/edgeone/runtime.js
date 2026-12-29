import { createRemoteD1 } from '../common/remoteD1.js';
import { dispatch } from '../common/dispatch.js';
import { withProjectHeaders } from '../../functions/utils/projectHeaders.js';
import { limitFileResponse, parseUploadForm, readUploadFile, uploadLimits } from './limits.js';
import { databaseKeys, readProductionSettings } from './config.js';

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

// 配置变更时同步切换数据库，避免复用旧连接及其迁移检查结果。
let active;
export function bindings(platformEnv) {
    const value = platformEnv.IMGBED_CONFIG;
    if (value && active?.value === value) return { ...active.env };
    // 单独构建时仍可从 Makers 控制台逐项配置环境变量。
    const source = value === undefined ? platformEnv : readProductionSettings(value);
    const img_d1 = createRemoteD1(source);
    // 云函数可能需要在返回响应前等待后台任务，单次请求只推进一批。
    img_d1.migrationBatchLimit = 1;
    const env = { ...source, STRICT_SECURITY_CONFIG: true, img_url: undefined, img_r2: undefined, img_d1 };
    for (const key of Object.values(databaseKeys).flat()) {
        delete env[key];
    }
    if (value) active = { value, env: { ...env } };
    return env;
}

export async function handleRequest(event, routes, dnsLookup) {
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
    env.DNS_LOOKUP = dnsLookup;
    try {
        const data = {
            serverRuntime: 'edgeone', imageResizing: false, fileSnapshot: true,
            uploadLimits, parseUploadForm, readUploadFile,
        };
        const request = clientRequest(event);
        const response = await dispatch(routes, request, env, data, waitUntil);
        if (!response) return withProjectHeaders(new Response('Not Found', { status: 404 }));
        const result = withProjectHeaders(await limitFileResponse(request, response));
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
