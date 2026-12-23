import { AUTH_SCOPE } from '../auth/authCore.js';

const DEFAULT_VERSION = '2025-03-26';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', DEFAULT_VERSION, '2024-11-05'];
const BATCH_VERSIONS = new Set([DEFAULT_VERSION, '2024-11-05']);
const BASE_HEADERS = {
    'Cache-Control': 'private, no-store, max-age=0',
    Vary: 'Origin',
};
const CORS_HEADERS = {
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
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

async function listAuthorizedTools(context, url, tools, authenticate) {
    const { env, request } = context;
    const decisions = new Map();
    const visible = [];

    for (const [name, { description, inputSchema, access }] of Object.entries(tools)) {
        if (access) {
            const key = `${access.authScope}:${access.requiredPermission ?? ''}`;
            if (!decisions.has(key)) {
                const { authorized } = await authenticate({
                    env,
                    request,
                    url,
                    requiredPermission: access.requiredPermission ?? null,
                    authScope: access.authScope,
                });
                decisions.set(key, authorized);
            }
            if (!decisions.get(key)) continue;
        }
        visible.push({ name, description, inputSchema });
    }

    return visible;
}

async function dispatch(context, url, { id, method, params }, tools, authenticate) {
    let result;
    switch (method) {
        case 'initialize':
            result = {
                protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
                    ? params.protocolVersion : DEFAULT_VERSION,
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
                return rpcError(-32603, 'Internal error.', id);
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
            result = await tools[name].call(context, args);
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

    try {
        const { authorized } = await authenticate({
            env, request, url, requiredPermission: null, authScope: AUTH_SCOPE.EITHER,
        });
        if (!authorized) return respond(rpcError(-32000, 'Unauthorized.'), 401, headers);
    } catch (error) {
        console.error('MCP authentication failed:', error);
        return respond(rpcError(-32603, 'Internal error.'), 500, headers);
    }

    const headerVersion = request.headers.get('MCP-Protocol-Version');
    if (headerVersion !== null && !PROTOCOL_VERSIONS.includes(headerVersion)) {
        return respond(rpcError(-32600, 'Unsupported MCP-Protocol-Version.'), 400, headers);
    }
    const protocolVersion = headerVersion ?? DEFAULT_VERSION;

    let body;
    try {
        body = await request.json();
    } catch {
        return respond(rpcError(-32700, 'Parse error.'), 400, headers);
    }

    const batch = Array.isArray(body);
    if (batch && !BATCH_VERSIONS.has(protocolVersion)) {
        return respond(rpcError(-32600, 'Batch requests are not supported for this protocol version.'), 400, headers);
    }

    const messages = batch ? body : [body];
    const invalidRequest = rpcError(-32600, 'Invalid request.');
    if (messages.length === 0) return respond(invalidRequest, 400, headers);

    const responses = [];
    for (const message of messages) {
        if (isResponse(message)) {
            continue;
        }
        if (!isRequest(message)) {
            if (!batch) return respond(invalidRequest, 400, headers);
            responses.push(invalidRequest);
        } else if (Object.hasOwn(message, 'id')) {
            responses.push(await dispatch(context, url, message, tools, authenticate));
        }
    }
    if (responses.length === 0) return respond(null, 202, headers);
    return respond(batch ? responses : responses[0], 200, headers);
}
