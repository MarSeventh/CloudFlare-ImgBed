import { AUTH_SCOPE } from '../auth/authCore.js';

const LATEST_PROTOCOL_VERSION = '2025-11-25';
const DEFAULT_HEADER_VERSION = '2025-03-26';
const PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, '2025-06-18', DEFAULT_HEADER_VERSION, '2024-11-05'];
const BATCH_VERSIONS = new Set([DEFAULT_HEADER_VERSION, '2024-11-05']);
export const MAX_BATCH_SIZE = 20;
export const MAX_REQUEST_BODY_BYTES = 30 * 1024 * 1024;
const BASE_HEADERS = {
    'Cache-Control': 'private, no-store, max-age=0',
    Vary: 'Origin',
};
const CORS_HEADERS = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, authCode, Mcp-Session-Id, Mcp-Protocol-Version, Accept',
};

function buildHeaders(origin, extra = {}) {
    return {
        ...BASE_HEADERS,
        ...CORS_HEADERS,
        ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
        ...extra,
    };
}

function isValidOrigin(origin, requestUrl) {
    if (origin === null) return true;
    try {
        const parsed = new URL(origin);
        return parsed.origin === origin && parsed.origin === requestUrl.origin;
    } catch {
        return false;
    }
}

function respond(body, status = 200, headers = BASE_HEADERS) {
    return body === null
        ? new Response(null, { status, headers })
        : Response.json(body, { status, headers });
}

function rpcError(code, message, id = null) {
    return { jsonrpc: '2.0', error: { code, message }, id };
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidId(id) {
    return id === null || typeof id === 'string' || typeof id === 'number';
}

function isRequest(message) {
    return isObject(message) && message.jsonrpc === '2.0' && typeof message.method === 'string'
        && (message.params === undefined || isObject(message.params) || Array.isArray(message.params))
        && (message.id === undefined || isValidId(message.id));
}

function isResponse(message) {
    if (!isObject(message) || message.jsonrpc !== '2.0' || Object.hasOwn(message, 'method')) {
        return false;
    }
    if (!Object.hasOwn(message, 'id') || !isValidId(message.id)) {
        return false;
    }
    const hasResult = Object.hasOwn(message, 'result');
    const hasError = Object.hasOwn(message, 'error');
    if (hasResult === hasError) return false;
    if (hasError) {
        return isObject(message.error)
            && typeof message.error.code === 'number'
            && typeof message.error.message === 'string';
    }
    return true;
}

function isJsonContentType(contentType) {
    if (typeof contentType !== 'string') return false;
    return contentType.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

async function readJsonBody(request, maxBytes) {
    const contentLength = request.headers.get('Content-Length');
    if (contentLength !== null) {
        const parsed = Number(contentLength);
        if (Number.isFinite(parsed) && parsed > maxBytes) {
            return { tooLarge: true };
        }
    }

    if (!request.body) {
        return { parseError: true };
    }

    const reader = request.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                await reader.cancel();
                return { tooLarge: true };
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const buffer = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
    }

    try {
        return { body: JSON.parse(new TextDecoder().decode(buffer)) };
    } catch {
        return { parseError: true };
    }
}

function createRequestAuthenticator(authenticate) {
    const cache = new Map();
    return options => {
        const authScope = options.authScope ?? AUTH_SCOPE.EITHER;
        const requiredPermission = options.requiredPermission ?? null;
        const key = `${authScope}:${requiredPermission ?? ''}`;
        if (!cache.has(key)) {
            cache.set(key, Promise.resolve().then(() => authenticate({
                ...options,
                authScope,
                requiredPermission,
                throwOnError: true,
            })));
        }
        return cache.get(key);
    };
}

async function listAuthorizedTools(context, url, tools, authenticate) {
    const { env, request } = context;
    const entries = Object.entries(tools);
    const uniqueAccess = new Map();
    for (const [, { access }] of entries) {
        if (!access) continue;
        const key = `${access.authScope}:${access.requiredPermission ?? ''}`;
        if (!uniqueAccess.has(key)) uniqueAccess.set(key, access);
    }

    const checks = await Promise.all(
        Array.from(uniqueAccess, async ([key, access]) => {
            const { authorized } = await authenticate({
                env,
                request,
                url,
                requiredPermission: access.requiredPermission ?? null,
                authScope: access.authScope,
                throwOnError: true,
            });
            return [key, authorized];
        })
    );
    const decisions = new Map(checks);

    return entries
        .filter(([, { access }]) => !access || decisions.get(`${access.authScope}:${access.requiredPermission ?? ''}`))
        .map(([name, { description, inputSchema }]) => ({ name, description, inputSchema }));
}

async function dispatch(context, url, { id, method, params }, tools, authenticate) {
    let result;
    switch (method) {
        case 'initialize':
            result = {
                protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
                    ? params.protocolVersion : LATEST_PROTOCOL_VERSION,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'cloudflare-imgbed', version: '1.0.0' },
            };
            break;
        case 'ping':
            result = {};
            break;
        case 'tools/list':
            try {
                result = { tools: await listAuthorizedTools(context, url, tools, authenticate) };
            } catch (error) {
                console.error('MCP tool authorization failed:', error);
                return rpcError(-32603, 'Authentication service unavailable.', id);
            }
            break;
        case 'tools/call': {
            const { name, arguments: args = {} } = params ?? {};
            if (typeof name !== 'string' || !Object.hasOwn(tools, name)) {
                return rpcError(-32602, 'Unknown tool.', id);
            }
            if (!isObject(args)) {
                return rpcError(-32602, 'Tool arguments must be an object.', id);
            }
            result = await tools[name].call(context, args, { authenticate });
            break;
        }
        default:
            return rpcError(-32601, 'Method not found.', id);
    }
    return { jsonrpc: '2.0', result, id };
}

export async function handleMcpRequest(context, tools, authenticate) {
    const { request, env } = context;
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');

    if (!isValidOrigin(origin, url)) {
        return respond(rpcError(-32000, 'Forbidden origin.'), 403, BASE_HEADERS);
    }

    const headers = buildHeaders(origin);
    if (request.method === 'OPTIONS') {
        return respond(null, 204, headers);
    }
    if (request.method !== 'POST') {
        return respond(rpcError(-32000, 'Method not allowed.'), 405, {
            ...headers, Allow: 'POST, OPTIONS',
        });
    }

    const requestAuth = createRequestAuthenticator(authenticate);
    try {
        const { authorized } = await requestAuth({
            env, request, url, requiredPermission: null, authScope: AUTH_SCOPE.EITHER,
        });
        if (!authorized) return respond(rpcError(-32000, 'Unauthorized.'), 401, headers);
    } catch (error) {
        console.error('MCP authentication unavailable:', error);
        return respond(rpcError(-32603, 'Authentication service unavailable.'), 503, headers);
    }

    const headerVersion = request.headers.get('MCP-Protocol-Version');
    if (headerVersion !== null && !PROTOCOL_VERSIONS.includes(headerVersion)) {
        return respond(rpcError(-32600, 'Unsupported MCP-Protocol-Version.'), 400, headers);
    }
    const protocolVersion = headerVersion ?? DEFAULT_HEADER_VERSION;

    if (!isJsonContentType(request.headers.get('Content-Type'))) {
        return respond(rpcError(-32600, 'Content-Type must be application/json.'), 415, headers);
    }

    const { body, tooLarge, parseError } = await readJsonBody(request, MAX_REQUEST_BODY_BYTES);
    if (tooLarge) {
        return respond(rpcError(-32600, 'Request body too large.'), 413, headers);
    }
    if (parseError) {
        return respond(rpcError(-32700, 'Parse error.'), 400, headers);
    }

    const batch = Array.isArray(body);
    if (batch && !BATCH_VERSIONS.has(protocolVersion)) {
        return respond(rpcError(-32600, 'Batch requests are not supported for this protocol version.'), 400, headers);
    }

    const messages = batch ? body : [body];
    const invalidRequest = rpcError(-32600, 'Invalid request.');
    if (messages.length === 0) return respond(invalidRequest, 400, headers);
    if (batch && messages.length > MAX_BATCH_SIZE) {
        return respond(rpcError(-32600, `Batch size exceeds maximum of ${MAX_BATCH_SIZE}.`), 400, headers);
    }

    const responses = [];
    for (const message of messages) {
        if (isResponse(message)) {
            continue;
        }
        if (!isRequest(message)) {
            if (!batch) return respond(invalidRequest, 400, headers);
            responses.push(invalidRequest);
        } else if (Object.hasOwn(message, 'id')) {
            responses.push(await dispatch(context, url, message, tools, requestAuth));
        }
    }
    if (responses.length === 0) return respond(null, 202, headers);
    return respond(batch ? responses : responses[0], 200, headers);
}
