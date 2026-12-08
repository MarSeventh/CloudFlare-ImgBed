import { AUTH_SCOPE } from '../auth/authCore.js';

const DEFAULT_VERSION = '2025-03-26';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', DEFAULT_VERSION, '2024-11-05'];
const RESPONSE_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, authCode, Mcp-Session-Id, Mcp-Protocol-Version, Accept',
    'Cache-Control': 'private, no-store, max-age=0',
};

function respond(body, status = 200, headers = RESPONSE_HEADERS) {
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

function isRequest(message) {
    return isObject(message) && message.jsonrpc === '2.0' && typeof message.method === 'string'
        && (message.params === undefined || isObject(message.params) || Array.isArray(message.params))
        && (message.id === undefined || message.id === null || ['string', 'number'].includes(typeof message.id));
}

async function dispatch(context, { id, method, params }, tools) {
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
            result = {
                tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({
                    name, description, inputSchema,
                })),
            };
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
    if (request.method === 'OPTIONS') {
        return respond(null, 204);
    }
    if (request.method !== 'POST') {
        return respond(rpcError(-32000, 'Method not allowed.'), 405, {
            ...RESPONSE_HEADERS, Allow: 'POST, OPTIONS',
        });
    }

    const url = new URL(request.url);
    try {
        const { authorized } = await authenticate({
            env, request, url, requiredPermission: null, authScope: AUTH_SCOPE.EITHER,
        });
        if (!authorized) return respond(rpcError(-32000, 'Unauthorized.'), 401);
    } catch (error) {
        console.error('MCP authentication failed:', error);
        return respond(rpcError(-32603, 'Internal error.'), 500);
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return respond(rpcError(-32700, 'Parse error.'), 400);
    }

    const batch = Array.isArray(body);
    const requests = batch ? body : [body];
    const invalidRequest = rpcError(-32600, 'Invalid request.');
    if (requests.length === 0) return respond(invalidRequest, 400);

    const responses = [];
    for (const message of requests) {
        if (!isRequest(message)) {
            if (!batch) return respond(invalidRequest, 400);
            responses.push(invalidRequest);
        } else if (Object.hasOwn(message, 'id')) {
            responses.push(await dispatch(context, message, tools));
        }
    }
    if (responses.length === 0) return respond(null, 202);
    return respond(batch ? responses : responses[0]);
}
