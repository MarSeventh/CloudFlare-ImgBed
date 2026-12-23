import assert from 'node:assert/strict';
import { createContext } from './helpers/context.js';
import { memoryDatabase } from './helpers/loadFunction.js';

const ORIGIN = 'https://img.test';
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const DUAL_TOOLS = ['list_channels', 'get_directory_tree', 'get_random_file'];
const MANAGE_TOOLS = [
    'update_file_metadata', 'rename_file', 'move_file', 'get_file_tags',
    'update_file_tags', 'list_tags', 'get_quota',
];
const TOOL_NAMES = [
    'upload_file', 'list_files', 'get_file_info', 'delete_file', 'delete_files',
    ...MANAGE_TOOLS, ...DUAL_TOOLS,
];
const EXTERNAL_UPLOAD = {
    fileName: 'external.png',
    uploadNameType: 'origin',
    uploadChannel: 'external',
    externalUrl: 'https://media.invalid/picture.png',
};

function rpc(method, params, id = 1) {
    return { jsonrpc: '2.0', method, params, id };
}

function toolError(result, message) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
}

function photo(id, metadata = {}) {
    return {
        id,
        metadata: {
            FileName: id.split('/').at(-1),
            FileType: 'image/png',
            FileSize: '1.00',
            TimeStamp: Date.UTC(2025, 0, 1),
            Directory: id.slice(0, id.lastIndexOf('/') + 1),
            Channel: 'CloudflareR2',
            ChannelName: 'R2_env',
            Tags: [],
            ...metadata,
        },
    };
}

describe('Streamable HTTP MCP', () => {
    let onRequest, createMcpTools, MAX_UPLOAD_BYTES, handleMcpRequest, MAX_BATCH_SIZE, MAX_REQUEST_BODY_BYTES, createSession;
    let db, env, objects, previousCaches;

    before(async () => {
        await import('../deploy/server/register.mjs');
        ({ onRequest } = await import('../functions/api/mcp.js'));
        ({ createMcpTools, MAX_UPLOAD_BYTES } = await import('../functions/utils/mcp/tools.js'));
        ({ handleMcpRequest, MAX_BATCH_SIZE, MAX_REQUEST_BODY_BYTES } = await import('../functions/utils/mcp/protocol.js'));
        ({ createSession } = await import('../functions/utils/auth/sessionManager.js'));
    });

    beforeEach(async () => {
        db = memoryDatabase();
        objects = new Map();
        env = {
            SERVER_RUNTIME: 'node',
            img_url: {
                ...db,
                async getWithMetadata(key) {
                    return await db.getWithMetadata(key) ?? { value: null, metadata: null };
                },
            },
            img_r2: {
                async put(id, body) { objects.set(id, new Uint8Array(await new Response(body).arrayBuffer())); },
                async get(id) { return objects.has(id) ? { body: new Response(objects.get(id)).body } : null; },
                async delete(id) { objects.delete(id); },
            },
        };
        previousCaches = globalThis.caches;
        const entries = new Map();
        globalThis.caches = { default: {
            async match(key) { return entries.get(key)?.clone(); },
            async put(key, response) {
                if (response.body) entries.set(key, response.clone());
                else entries.delete(key);
            },
        } };
        await seed();
    });

    afterEach(() => {
        if (previousCaches === undefined) delete globalThis.caches;
        else globalThis.caches = previousCaches;
    });

    async function seed(...files) {
        for (const { id, metadata } of files) {
            await db.put(id, '', { metadata });
            if (metadata.Channel === 'CloudflareR2') objects.set(id, Uint8Array.of(1, 2, 3));
        }
        await db.put('manage@index@meta', JSON.stringify({ chunkCount: 1, totalCount: files.length }));
        await db.put('manage@index_0', JSON.stringify(files));
    }

    function configureAuth() {
        Object.assign(env, { BASIC_USER: 'admin', BASIC_PASS: 'admin-password', AUTH_CODE: 'user-code' });
    }

    function putConfig(section, config) {
        return db.put(`manage@sysConfig@${section}`, JSON.stringify(config));
    }

    async function request(payload, { method = 'POST', headers = {}, query = '', raw = false, handler = onRequest } = {}) {
        const context = createContext(`${ORIGIN}/api/mcp${query}`, {
            env, method,
            body: raw ? payload : JSON.stringify(payload),
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        });
        context.data = {};
        const response = await handler(context);
        await Promise.all(context.backgroundTasks);
        const sentOrigin = context.request.headers.get('Origin');
        const expectedAcao = response.status !== 403 && sentOrigin === ORIGIN ? ORIGIN : null;
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), expectedAcao);
        assert.equal(response.headers.get('Vary'), 'Origin');
        assert.equal(response.headers.get('Cache-Control'), 'private, no-store, max-age=0');
        assert.equal(response.headers.has('Mcp-Session-Id'), false);
        return response;
    }

    async function listTools(options) {
        const response = await request(rpc('tools/list'), options);
        assert.equal(response.status, 200);
        const { result, error } = await response.json();
        assert.ok(result, JSON.stringify(error));
        return result.tools.map(({ name }) => name).sort();
    }

    async function call(name, args, options) {
        const response = await request(rpc('tools/call', { name, arguments: args }), options);
        assert.equal(response.status, 200);
        const { result, error } = await response.json();
        assert.ok(result, JSON.stringify(error));
        assert.equal(result.content.length, 1);
        assert.equal(result.content[0].type, 'text');
        return result;
    }

    async function run(name, args, options) {
        const result = await call(name, args, options);
        assert.equal(result.isError, undefined, result.content[0].text);
        return JSON.parse(result.content[0].text);
    }

    it('serves preflight and rejects GET and DELETE without requiring authentication', async () => {
        configureAuth();
        const preflight = await request(undefined, { method: 'OPTIONS', headers: { Origin: ORIGIN } });
        assert.equal(preflight.status, 204);
        assert.equal(await preflight.text(), '');
        assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
        assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
        assert.equal(preflight.headers.get('Access-Control-Allow-Headers'),
            'Content-Type, Authorization, authCode, Mcp-Session-Id, Mcp-Protocol-Version, Accept');
        for (const method of ['GET', 'DELETE']) {
            const response = await request(undefined, { method });
            assert.equal(response.status, 405);
            assert.equal(response.headers.get('Allow'), 'POST, OPTIONS');
            assert.deepEqual(await response.json(), {
                jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
            });
        }
    });

    it('validates the Origin header on all methods and returns 403 for invalid origins', async () => {
        const sameOrigin = await request(rpc('ping'), { headers: { Origin: ORIGIN } });
        assert.equal(sameOrigin.status, 200);
        assert.equal(sameOrigin.headers.get('Access-Control-Allow-Origin'), ORIGIN);
        assert.deepEqual(await sameOrigin.json(), { jsonrpc: '2.0', result: {}, id: 1 });

        const invalidOrigins = [
            'https://evil.test',
            'http://img.test',
            'https://img.test:8443',
            'https://img.test/',
            'https://img.test/path',
            'null',
            '',
            'not-a-url',
        ];
        configureAuth();
        for (const origin of invalidOrigins) {
            for (const method of ['POST', 'OPTIONS', 'GET', 'DELETE']) {
                const response = await request(method === 'POST' ? rpc('ping') : undefined, {
                    method,
                    headers: { Origin: origin },
                });
                assert.equal(response.status, 403, `Expected 403 for ${method} Origin: ${origin}`);
                assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
                assert.deepEqual(await response.json(), {
                    jsonrpc: '2.0', error: { code: -32000, message: 'Forbidden origin.' }, id: null,
                });
            }
        }
    });

    it('validates the MCP-Protocol-Version request header and rejects unsupported values with 400', async () => {
        for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
            const response = await request(rpc('ping'), { headers: { 'MCP-Protocol-Version': version } });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { jsonrpc: '2.0', result: {}, id: 1 });
        }
        for (const invalidVersion of ['2099-01-01', 'invalid', '', '2025-06-18, 2025-11-25']) {
            const response = await request(rpc('ping'), { headers: { 'MCP-Protocol-Version': invalidVersion } });
            assert.equal(response.status, 400, `Expected 400 for MCP-Protocol-Version: ${invalidVersion}`);
            const body = await response.json();
            assert.equal(body.id, null);
            assert.equal(body.error.code, -32600);
        }
    });

    it('negotiates all supported versions and falls back to the latest supported version 2025-11-25', async () => {
        for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2099-01-01', undefined]) {
            const response = await request(rpc('initialize', { protocolVersion: version }, 'init'));
            assert.equal(response.status, 200);
            assert.match(response.headers.get('Content-Type'), /^application\/json/);
            assert.deepEqual(await response.json(), {
                jsonrpc: '2.0', id: 'init', result: {
                    protocolVersion: version && version !== '2099-01-01' ? version : '2025-11-25',
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'cloudflare-imgbed', version: '1.0.0' },
                },
            });
        }
    });

    it('requires application/json Content-Type on POST requests', async () => {
        for (const contentType of ['application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON;charset=UTF-8']) {
            const ok = await request(rpc('ping'), { headers: { 'Content-Type': contentType } });
            assert.equal(ok.status, 200, `Expected 200 for Content-Type: ${contentType}`);
        }
        for (const contentType of ['text/plain', 'multipart/form-data', 'application/json-patch+json', '']) {
            const bad = await request(rpc('ping'), { headers: { 'Content-Type': contentType } });
            assert.equal(bad.status, 415, `Expected 415 for Content-Type: ${contentType}`);
            const body = await bad.json();
            assert.equal(body.id, null);
            assert.equal(body.error.code, -32600);
        }
        const noHeaderCtx = createContext(`${ORIGIN}/api/mcp`, {
            env, method: 'POST', body: JSON.stringify(rpc('ping')),
        });
        noHeaderCtx.data = {};
        const missingContentType = await onRequest(noHeaderCtx);
        assert.equal(missingContentType.status, 415);

        const oversized = await request(rpc('ping'), {
            headers: { 'Content-Length': String(MAX_REQUEST_BODY_BYTES + 1) },
        });
        assert.equal(oversized.status, 413);
        assert.equal((await oversized.json()).error.code, -32600);
    });

    it('returns empty 202 responses for notifications and JSON-RPC responses', async () => {
        const noId = { jsonrpc: '2.0', method: 'notifications/custom', params: {} };
        const toolWithoutId = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'upload_file', arguments: EXTERNAL_UPLOAD } };
        const okResponse = { jsonrpc: '2.0', id: 1, result: {} };
        const errResponse = { jsonrpc: '2.0', id: 'req-2', error: { code: -32601, message: 'Method not found' } };
        for (const message of [INITIALIZED, noId, okResponse, errResponse, [INITIALIZED, noId, toolWithoutId]]) {
            const response = await request(message);
            assert.equal(response.status, 202);
            assert.equal(await response.text(), '');
        }
        assert.equal(await db.getWithMetadata('external.png'), null);
    });

    it('answers ping before initialization and advertises all 15 tool schemas when auth is unconfigured', async () => {
        const ping = await request(rpc('ping', undefined, 0));
        assert.deepEqual(await ping.json(), { jsonrpc: '2.0', result: {}, id: 0 });
        const list = await request(rpc('tools/list'), { headers: { 'Mcp-Protocol-Version': '2025-11-25' } });
        const { result: { tools } } = await list.json();
        assert.deepEqual(tools.map(({ name }) => name).sort(), [...TOOL_NAMES].sort());
        for (const tool of tools) {
            assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name']);
            assert.ok(tool.description);
            assert.equal(tool.inputSchema.type, 'object');
        }
    });

    it('gates JSON-RPC batching by protocol version', async () => {
        for (const headers of [{}, { 'MCP-Protocol-Version': '2025-03-26' }, { 'MCP-Protocol-Version': '2024-11-05' }]) {
            const response = await request([
                rpc('ping', undefined, 'first'), INITIALIZED, null, rpc('ping', undefined, null),
                rpc('unknown', {}, 8),
            ], { headers });
            assert.equal(response.status, 200);
            const batch = await response.json();
            assert.deepEqual(batch.map(({ id }) => id), ['first', null, null, 8]);
            assert.deepEqual(batch.map(({ error }) => error?.code), [undefined, -32600, undefined, -32601]);
            const single = await request([rpc('ping')], { headers });
            assert.deepEqual(await single.json(), [{ jsonrpc: '2.0', result: {}, id: 1 }]);
        }

        for (const version of ['2025-06-18', '2025-11-25']) {
            for (const payload of [[rpc('ping')], [INITIALIZED], [rpc('tools/call', { name: 'upload_file', arguments: EXTERNAL_UPLOAD })]]) {
                const response = await request(payload, { headers: { 'MCP-Protocol-Version': version } });
                assert.equal(response.status, 400, `Expected 400 for batch under ${version}`);
                const body = await response.json();
                assert.equal(body.id, null);
                assert.equal(body.error.code, -32600);
            }
        }
        assert.equal(await db.getWithMetadata('external.png'), null);
    });

    it('enforces a batch size cap and caches auth checks across a single HTTP request', async () => {
        const atLimit = Array.from({ length: MAX_BATCH_SIZE }, (_, i) => rpc('ping', undefined, i));
        const ok = await request(atLimit);
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).length, MAX_BATCH_SIZE);

        const overLimit = [
            ...atLimit,
            rpc('tools/call', { name: 'upload_file', arguments: EXTERNAL_UPLOAD }, 'extra'),
        ];
        const rejected = await request(overLimit);
        assert.equal(rejected.status, 400);
        const rejectedBody = await rejected.json();
        assert.equal(rejectedBody.id, null);
        assert.equal(rejectedBody.error.code, -32600);
        assert.equal(await db.getWithMetadata('external.png'), null);

        const authCalls = [];
        let activeCalls = 0;
        let maxConcurrency = 0;
        const trackingAuth = async options => {
            authCalls.push(`${options.authScope}:${options.requiredPermission ?? ''}`);
            activeCalls += 1;
            maxConcurrency = Math.max(maxConcurrency, activeCalls);
            await Promise.resolve();
            activeCalls -= 1;
            return { authorized: true, authType: 'admin' };
        };
        const tools = createMcpTools({
            handlers: {
                async listFiles() { return Response.json({ files: [], totalCount: 0 }); },
            },
        });
        const handler = ctx => handleMcpRequest(ctx, tools, trackingAuth);
        const batchResponse = await request([
            rpc('tools/list', {}, 1),
            rpc('tools/list', {}, 2),
            rpc('tools/call', { name: 'list_files', arguments: {} }, 3),
            rpc('tools/call', { name: 'list_files', arguments: {} }, 4),
        ], { handler });
        assert.equal(batchResponse.status, 200);
        assert.equal(new Set(authCalls).size, authCalls.length);
        assert.ok(maxConcurrency > 1, `Expected concurrent auth checks in tools/list, saw max concurrency ${maxConcurrency}`);
    });

    it('reports malformed JSON, invalid requests, unknown methods and invalid tool parameters', async () => {
        const malformed = await request('{', { raw: true });
        assert.equal(malformed.status, 400);
        assert.equal((await malformed.json()).error.code, -32700);
        for (const payload of [
            [], null, 'ping', {}, rpc('ping', false), rpc('ping', {}, true),
            { jsonrpc: '2.0', id: 1 },
            { jsonrpc: '2.0', id: 1, result: {}, error: { code: -1, message: 'both' } },
        ]) {
            const response = await request(payload);
            assert.equal(response.status, 400);
            const { id, error } = await response.json();
            assert.equal(id, null);
            assert.equal(error.code, -32600);
        }
        for (const [payload, code] of [
            [rpc('missing'), -32601],
            [rpc('tools/call', { name: 'missing' }), -32602],
            [rpc('tools/call', { name: 'constructor' }), -32602],
            [rpc('tools/call', { name: 'list_files', arguments: [] }), -32602],
        ]) {
            const response = await request(payload);
            assert.equal(response.status, 200);
            const { id, error } = await response.json();
            assert.equal(id, 1);
            assert.equal(error.code, code);
        }
    });

    it('authenticates before parsing and rejects expired API tokens', async () => {
        configureAuth();
        await putConfig('security', { apiTokens: { tokens: {
            expired: { token: 'expired-token', permissions: ['list'], expiresAt: '2000-01-01T00:00:00Z' },
        } } });
        const anonymous = await request('{', { raw: true });
        assert.equal(anonymous.status, 401);
        const expired = await request(rpc('ping'), { headers: { Authorization: 'Bearer expired-token' } });
        assert.equal(expired.status, 401);
    });

    it('filters tools/list and enforces execution for partially configured scopes', async () => {
        env.BASIC_USER = 'admin';
        assert.deepEqual(await listTools(), ['upload_file', ...DUAL_TOOLS].sort());
        assert.equal((await run('upload_file', EXTERNAL_UPLOAD)).src, `${ORIGIN}/file/external.png`);
        toolError(await call('list_files'), /^Unauthorized:/);

        delete env.BASIC_USER;
        env.AUTH_CODE = 'user-code';
        assert.deepEqual(await listTools(), TOOL_NAMES.filter(name => name !== 'upload_file').sort());
        assert.equal((await run('list_files')).totalCount, 1);
        toolError(await call('upload_file', EXTERNAL_UPLOAD), /^Unauthorized:/);
    });

    it('filters tools/list by API token permissions and sessions while enforcing permissions on call', async () => {
        configureAuth();
        await seed(...['album/main.png', 'delete.png', 'batch.png', 'rename.png', 'move.png'].map(id => photo(id)));
        const fileId = 'album/main.png';
        const calls = {
            upload: [['upload_file', EXTERNAL_UPLOAD]],
            list: [['list_files'], ['get_file_info', { fileId }]],
            delete: [['delete_file', { fileId: 'delete.png' }], ['delete_files', { fileIds: ['batch.png'] }]],
            manage: [
                ['update_file_metadata', { fileId, fileName: 'updated.png' }],
                ['rename_file', { fileId: 'rename.png', newFileId: 'renamed.png' }],
                ['move_file', { fileId: 'move.png', dist: 'album' }],
                ['get_file_tags', { fileId }],
                ['update_file_tags', { fileId, tags: ['test'] }],
                ['list_tags'],
                ['get_quota'],
            ],
        };
        const permissions = Object.keys(calls);
        await putConfig('security', { apiTokens: { tokens: {
            ...Object.fromEntries(permissions.map(permission => [
                permission, { token: `${permission}-token`, permissions: [permission] },
            ])),
            combo: { token: 'combo-token', permissions: ['upload', 'list'] },
            full: { token: 'full-token', permissions },
            none: { token: 'none-token', permissions: [] },
        } } });
        const token = name => ({ headers: { Authorization: `Bearer ${name}-token` } });

        for (const [required, entries] of Object.entries(calls)) {
            const expectedTools = [...entries.map(([name]) => name), ...DUAL_TOOLS].sort();
            assert.deepEqual(await listTools(token(required)), expectedTools);
            for (const [name, args] of entries) {
                for (const other of permissions.filter(permission => permission !== required)) {
                    toolError(await call(name, args, token(other)), /^(?:Unauthorized:|HTTP 401: Unauthorized)/);
                }
                await run(name, args, token(required));
            }
        }

        assert.deepEqual(await listTools(token('combo')), ['upload_file', 'list_files', 'get_file_info', ...DUAL_TOOLS].sort());
        assert.deepEqual(await listTools(token('full')), [...TOOL_NAMES].sort());
        assert.deepEqual(await listTools(token('none')), [...DUAL_TOOLS].sort());

        const adminSession = await createSession(env, 'admin', 'admin');
        const userSession = await createSession(env, 'user');
        assert.deepEqual(await listTools({ headers: { Cookie: `admin_session=${adminSession.token}` } }), [...TOOL_NAMES].sort());
        assert.deepEqual(await listTools({ headers: { Cookie: `user_session=${userSession.token}` } }), ['upload_file', ...DUAL_TOOLS].sort());

        const rawListToken = { headers: { Authorization: 'list-token' } };
        assert.deepEqual(await listTools(rawListToken), ['list_files', 'get_file_info', ...DUAL_TOOLS].sort());
        await run('list_files', {}, rawListToken);
        toolError(await call('upload_file', EXTERNAL_UPLOAD, rawListToken), /^Unauthorized:/);
        toolError(await call('delete_file', { fileId }, rawListToken), /^Unauthorized:/);
    });

    it('preserves authCode sources and priority while hiding and denying all management tools', async () => {
        configureAuth();
        const options = {
            query: '?authCode=user%2Dcode',
            headers: { authCode: 'wrong', Referer: `${ORIGIN}/?authCode=wrong`, Cookie: 'authCode=wrong' },
        };
        const userTools = ['upload_file', ...DUAL_TOOLS].sort();
        assert.deepEqual(await listTools(options), userTools);
        await run('upload_file', EXTERNAL_UPLOAD, options);
        for (const headers of [
            { authCode: 'user-code' },
            { Referer: `${ORIGIN}/?authCode=user-code` },
            { Cookie: 'authCode=user%2Dcode' },
        ]) {
            assert.deepEqual(await listTools({ headers }), userTools);
            await run('list_channels', {}, { headers });
        }
        assert.equal((await request(rpc('ping'), {
            query: '?authCode=wrong', headers: { authCode: 'user-code' },
        })).status, 401);
        for (const name of ['list_files', 'get_file_info', 'delete_file', 'delete_files', ...MANAGE_TOOLS]) {
            toolError(await call(name, {}, options), /^Unauthorized:/);
        }
        await putConfig('page', { config: [{ id: 'showDirectorySuggestions', value: false }] });
        toolError(await call('get_directory_tree', {}, options), /^HTTP 403:.*Directory suggestions disabled/);
    });

    it('fails closed with 503 when authentication storage is unavailable', async () => {
        for (const withAuth of [false, true]) {
            if (withAuth) configureAuth();
            env.img_url = {
                ...env.img_url,
                async get() { throw new Error('storage down'); },
                async getWithMetadata() { throw new Error('storage down'); },
            };
            for (const payload of [
                rpc('ping'),
                rpc('tools/list'),
                rpc('tools/call', { name: 'list_files', arguments: {} }),
                rpc('tools/call', { name: 'upload_file', arguments: EXTERNAL_UPLOAD }),
                rpc('tools/call', { name: 'list_channels', arguments: {} }),
                rpc('tools/call', { name: 'get_directory_tree', arguments: {} }),
            ]) {
                const response = await request(payload);
                assert.equal(response.status, 503, `Expected 503 (withAuth=${withAuth}) for ${payload.method}`);
                const body = await response.json();
                assert.equal(body.error.code, -32603);
                assert.equal(body.result, undefined);
            }

            const directTools = createMcpTools();
            const directContext = createContext(`${ORIGIN}/api/mcp`, { method: 'POST', env });
            toolError(await directTools.list_files.call(directContext, {}), /^Authentication service unavailable$/);
            toolError(await directTools.upload_file.call(directContext, EXTERNAL_UPLOAD), /^Authentication service unavailable$/);
            toolError(await directTools.list_channels.call(directContext, {}), /^Authentication service unavailable$/);
            toolError(await directTools.get_directory_tree.call(directContext, {}), /^Authentication service unavailable$/);
            toolError(await directTools.get_random_file.call(directContext, {}), /^Authentication service unavailable$/);
        }
    });

    it('forwards only client and authentication headers and preserves the context on the child request', async () => {
        const forwarded = {
            authorization: 'Bearer fixture',
            cookie: 'fixture=value',
            authcode: 'header-code',
            referer: `${ORIGIN}/?authCode=referer-code`,
            'cf-connecting-ip': '192.0.2.1',
            'x-forwarded-for': '192.0.2.2',
            'x-real-ip': '192.0.2.3',
            'user-agent': 'test-client',
        };
        const context = createContext(`${ORIGIN}/api/mcp?authCode=query-code&other=unused`, {
            method: 'POST', env,
            headers: { ...forwarded, 'Content-Type': 'application/json', 'Content-Length': '100', 'X-Unrelated': 'test' },
        });
        context.data = {};
        const tools = createMcpTools({
            handlers: {
                async upload(child) {
                    assert.equal(child.env, context.env);
                    assert.equal(child.data, context.data);
                    assert.equal(child.waitUntil, context.waitUntil);
                    assert.equal(child.request.method, 'POST');
                    const url = new URL(child.request.url);
                    assert.equal(url.pathname, '/upload');
                    assert.deepEqual(Object.fromEntries(url.searchParams), {
                        uploadChannel: 'cfr2', serverCompress: 'false', returnFormat: 'full',
                        responseFormat: 'object', authCode: 'query-code',
                    });
                    const { 'content-type': contentType, ...headers } = Object.fromEntries(child.request.headers);
                    assert.deepEqual(headers, forwarded);
                    assert.match(contentType, /^multipart\/form-data; boundary=/);
                    assert.equal(await (await child.request.formData()).get('file').text(), 'x');
                    return Response.json({ src: '/file/file.txt' });
                },
            },
        });
        const result = await tools.upload_file.call(context, {
            fileName: 'file.txt', contentBase64: 'eA==', uploadChannel: 'cfr2', serverCompress: false,
        });
        assert.deepEqual(result, { content: [{ type: 'text', text: '{"src":"/file/file.txt"}' }] });
    });

    it('uploads raw base64, data URLs and external links through the real multipart route', async () => {
        await putConfig('upload', {
            fileExpiry: { enabled: true, defaultExpire: 'forever', allowCustom: true, options: ['1d', 'forever'] },
        });
        const upload = { uploadChannel: 'cfr2', channelName: 'R2_env', uploadFolder: 'album', uploadNameType: 'origin', autoRetry: false };
        const base64 = await run('upload_file', {
            ...upload, fileName: 'file.bin', contentBase64: 'AP+A', mimeType: 'application/x-example', expiry: '1d',
        }, { headers: { 'CF-Connecting-IP': '192.0.2.7' } });
        assert.equal(base64.src, `${ORIGIN}/file/album/file.bin`);
        assert.ok(base64.expiresAt > Date.now());
        assert.deepEqual(objects.get('album/file.bin'), Uint8Array.of(0, 255, 128));
        const { metadata: uploaded } = await db.getWithMetadata('album/file.bin');
        assert.equal(uploaded.ExpiresAt, base64.expiresAt);
        assert.equal(uploaded.FileType, 'application/x-example');
        assert.equal(uploaded.UploadIP, '192.0.2.7');

        const dataUrl = await run('upload_file', {
            ...upload, fileName: 'notes.txt', contentBase64: 'data:text/markdown;base64,bWNw', returnFormat: 'default',
        });
        assert.deepEqual(dataUrl, { src: '/file/album/notes.txt' });
        assert.deepEqual(objects.get('album/notes.txt'), Uint8Array.of(109, 99, 112));
        assert.equal((await db.getWithMetadata('album/notes.txt')).metadata.FileType, 'text/markdown');

        assert.deepEqual(await run('upload_file', EXTERNAL_UPLOAD), { src: `${ORIGIN}/file/external.png` });
        const { metadata: external } = await db.getWithMetadata('external.png');
        assert.equal(external.Channel, 'External');
        assert.equal(external.ExternalLink, EXTERNAL_UPLOAD.externalUrl);
        assert.equal(objects.has('external.png'), false);
    });

    it('authenticates upload_file before decoding, enforces size and enum validation, and respects blocked IPs', async () => {
        configureAuth();
        await putConfig('security', { apiTokens: { tokens: {
            listOnly: { token: 'list-only-token', permissions: ['list'] },
            uploadOnly: { token: 'upload-only-token', permissions: ['upload'] },
        } } });

        // Unauthorized callers fail on auth before argument validation or base64 decoding.
        const listAuth = { headers: { Authorization: 'Bearer list-only-token' } };
        toolError(await call('upload_file', {}, listAuth), /^Unauthorized:/);
        toolError(await call('upload_file', { fileName: 'bad.png', contentBase64: '!!!invalid!!!' }, listAuth), /^Unauthorized:/);

        // Injected authenticate is enforced for USER_ACCESS tools before handler execution.
        let handlerCalled = false;
        let seenAuth = null;
        const injectedTools = createMcpTools({
            authenticate: async opts => {
                seenAuth = opts;
                return { authorized: false, authType: null };
            },
            handlers: {
                async upload() { handlerCalled = true; return Response.json({ src: '/file/x.png' }); },
            },
        });
        const directCtx = createContext(`${ORIGIN}/api/mcp?authCode=user-code`, { method: 'POST', env });
        toolError(await injectedTools.upload_file.call(directCtx, { fileName: 'x.png', contentBase64: 'eA==' }), /^Unauthorized:/);
        assert.equal(handlerCalled, false);
        assert.equal(seenAuth.authScope, 'user');
        assert.equal(seenAuth.requiredPermission, 'upload');
        assert.equal(seenAuth.url.searchParams.get('authCode'), 'user-code');
        assert.equal(seenAuth.throwOnError, true);

        const uploadAuth = { headers: { Authorization: 'Bearer upload-only-token' } };
        // Invalid enum values are rejected instead of falling back silently.
        toolError(await call('upload_file', {
            fileName: 'bad.png', contentBase64: 'eA==', uploadChannel: 'r2',
        }, uploadAuth), /uploadChannel/);
        toolError(await call('upload_file', {
            fileName: 'bad.png', contentBase64: 'eA==', uploadChannel: 'cfr2', returnFormat: 'xml',
        }, uploadAuth), /returnFormat/);
        toolError(await call('upload_file', {
            fileName: 'bad.png', contentBase64: '!!!not-base64!!!', uploadChannel: 'cfr2',
        }, uploadAuth), /base64/i);
        toolError(await call('upload_file', {
            fileName: 'bad.png', contentBase64: 'eA==', mimeType: 123, uploadChannel: 'cfr2',
        }, uploadAuth), /mimeType must be a string/);

        // Oversized contentBase64 and oversized data-URL prefixes are rejected before decoding/handler execution.
        let oversizedHandlerCalled = false;
        const sizeTools = createMcpTools({
            authenticate: async () => ({ authorized: true, authType: 'user' }),
            handlers: {
                async upload() { oversizedHandlerCalled = true; return Response.json({ src: '/file/big.bin' }); },
            },
        });
        const oversizedBase64 = 'A'.repeat(Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 4);
        toolError(await sizeTools.upload_file.call(directCtx, {
            fileName: 'big.bin', contentBase64: oversizedBase64, uploadChannel: 'cfr2',
        }), /exceeds maximum/i);
        const oversizedDataUrlPrefix = `data:${'a'.repeat(300)};base64,eA==`;
        toolError(await sizeTools.upload_file.call(directCtx, {
            fileName: 'big-prefix.bin', contentBase64: oversizedDataUrlPrefix, uploadChannel: 'cfr2',
        }), /base64/i);
        assert.equal(oversizedHandlerCalled, false);

        // Blocked upload IP is rejected by the upload route.
        await db.put('manage@blockipList', '192.0.2.99');
        toolError(await call('upload_file', EXTERNAL_UPLOAD, {
            headers: { Authorization: 'Bearer upload-only-token', 'CF-Connecting-IP': '192.0.2.99' },
        }), /^HTTP 403:.*IP is blocked/);
    });

    it('lists filtered files and returns redacted file details with 404 for expired or missing files', async () => {
        const record = photo('album/秋/scene%.png', { Tags: ['travel'], TgBotToken: 'legacy-secret', ExpiryCleanupRetryAt: 1 });
        await seed(record, photo('album/archived%.png', { Tags: ['travel', 'archived'] }),
            photo('other/old.png', { ExpiresAt: Date.now() - 1000 }));
        const list = await run('list_files', {
            dir: 'album', search: '%', start: 0, count: 1, recursive: true, fileType: ['image'],
            channel: 'CloudflareR2', channelName: ['R2_env'], includeTags: ['travel'], excludeTags: 'archived',
            listType: 'None', accessStatus: 'normal', label: 'normal',
        });
        assert.deepEqual(list.files.map(({ name }) => name), [record.id]);
        const detail = await run('get_file_info', { fileId: record.id });
        assert.deepEqual(detail, list.files[0]);
        assert.equal(detail.metadata.FileName, 'scene%.png');
        assert.equal(Object.hasOwn(detail.metadata, 'TgBotToken'), false);
        assert.equal(Object.hasOwn(detail.metadata, 'ExpiryCleanupRetryAt'), false);
        for (const fileId of ['other/old.png', 'missing.png']) {
            toolError(await call('get_file_info', { fileId }), /^HTTP 404: File not found/);
        }
    });

    it('updates metadata, renames and moves nested files through the existing handlers', async () => {
        const file = photo('album/秋/旧图%.png');
        await seed(file);
        const expiresAt = Date.now() + 60_000;
        const { metadata } = await run('update_file_metadata', {
            fileId: file.id, fileName: 'display.webp', fileType: 'image/webp', expiresAt,
        });
        assert.deepEqual([metadata.FileName, metadata.FileType, metadata.ExpiresAt], ['display.webp', 'image/webp', expiresAt]);
        assert.equal(Object.hasOwn((await run('update_file_metadata', { fileId: file.id, expiresAt: null })).metadata, 'ExpiresAt'), false);

        const { newFileId: renamed } = await run('rename_file', { fileId: file.id, newFileId: 'album/秋/新图.webp' });
        assert.equal(renamed, 'album/秋/新图.webp');
        const moved = await run('move_file', { fileId: renamed, dist: 'archive/2026' });
        assert.equal(moved.newFileId, 'archive/2026/新图.webp');
        assert.equal(await db.getWithMetadata(file.id), null);
        assert.equal(await db.getWithMetadata(renamed), null);
        assert.equal((await db.getWithMetadata(moved.newFileId)).metadata.Directory, 'archive/2026/');
        assert.deepEqual([...objects], [[moved.newFileId, Uint8Array.of(1, 2, 3)]]);
    });

    it('requires an explicit string dist on move_file and allows empty string for root', async () => {
        const file = photo('album/nested/stay.png');
        await seed(file);

        for (const badArgs of [
            { fileId: file.id },
            { fileId: file.id, dist: null },
            { fileId: file.id, dist: 123 },
            { fileId: file.id, dist: { dir: 'archive' } },
            { fileId: file.id, destination: 'archive' },
        ]) {
            toolError(await call('move_file', badArgs), /dist is required and must be a string/);
            assert.ok(await db.getWithMetadata(file.id), 'file must remain in place when dist is invalid');
            assert.equal(await db.getWithMetadata('stay.png'), null);
        }

        const toRoot = await run('move_file', { fileId: file.id, dist: '' });
        assert.equal(toRoot.newFileId, 'stay.png');
        assert.equal(await db.getWithMetadata(file.id), null);
        assert.ok(await db.getWithMetadata('stay.png'));
    });

    it('gets, sets, adds, removes and autocompletes tags on a nested file', async () => {
        const fileId = 'album/秋/图%.png';
        await seed(photo(fileId));
        await run('update_file_tags', { fileId, tags: ['travel', 'sunset'], action: 'set' });
        assert.deepEqual((await run('list_tags', { prefix: 'tra', limit: 1 })).tags, ['travel']);
        await run('update_file_tags', { fileId, tags: ['sea'], action: 'add' });
        await run('update_file_tags', { fileId, tags: ['sunset'], action: 'remove' });
        assert.deepEqual((await run('get_file_tags', { fileId })).tags.sort(), ['sea', 'travel']);
    });

    it('deletes files singly and in a batch and keeps storage and the index consistent', async () => {
        const single = 'album/秋/图%.png';
        const batch = 'album/batch.png';
        const keep = 'album/keep.png';
        await seed(photo(single), photo(batch), photo(keep));
        assert.deepEqual(await run('delete_file', { fileId: single }), { success: true, fileId: single, existed: true });
        const result = await run('delete_files', { fileIds: [batch, 'missing.png'] });
        assert.deepEqual(result.deleted, [batch, 'missing.png']);
        assert.deepEqual(result.missing, ['missing.png']);
        assert.equal(await db.getWithMetadata(single), null);
        assert.equal(await db.getWithMetadata(batch), null);
        assert.deepEqual([...objects.keys()], [keep]);
        assert.deepEqual((await run('list_files', { dir: 'album', recursive: true })).files.map(({ name }) => name), [keep]);
    });

    it('normalizes and validates fileIds consistently with isFileId across all file tools', async () => {
        const record = photo('album/photo.png');
        await seed(record);

        // Leading/duplicate slashes work consistently in get_file_info and route-based tools.
        const info = await run('get_file_info', { fileId: '/album//photo.png' });
        assert.equal(info.name, record.id);
        const updated = await run('update_file_metadata', { fileId: '/album/photo.png', fileName: 'norm.png' });
        assert.equal(updated.metadata.FileName, 'norm.png');

        await putConfig('others', {});
        const key = 'manage@sysConfig@others';
        for (const badId of [
            key, ` /${key} `, '../escape.png', 'album/../escape.png', './dot.png',
            'album\\win.png', 'album/ctrl\u0000.png', 'album/nl\n.png',
            'album/a,b.png', 'album,..,target.png',
        ]) {
            toolError(await call('get_file_info', { fileId: badId }), /Invalid file ID/);
            toolError(await call('delete_file', { fileId: badId }), /Invalid file ID/);
            toolError(await call('delete_files', { fileIds: [badId] }), /Invalid file ID/);
            toolError(await call('move_file', { fileId: badId, dist: 'archive' }), /Invalid file ID/);
            toolError(await call('rename_file', { fileId: badId, newFileId: 'album/ok.png' }), /Invalid file ID/);
            toolError(await call('rename_file', { fileId: record.id, newFileId: badId }), /Invalid file ID/);
            toolError(await call('update_file_metadata', { fileId: badId, fileName: 'x.png' }), /Invalid file ID/);
            toolError(await call('get_file_tags', { fileId: badId }), /Invalid file ID/);
            toolError(await call('update_file_tags', { fileId: badId, tags: ['t'] }), /Invalid file ID/);
        }
        toolError(await call('rename_file', { fileId: record.id, newFileId: 'album/ctrl%00.png' }), /Invalid file ID/);
        assert.equal(await db.get(key), '{}');
        assert.ok(await db.getWithMetadata(record.id));
    });

    it('sanitizes unexpected internal handler errors and HTTP 5xx responses while preserving input validation errors', async () => {
        const tools = createMcpTools({
            authenticate: async () => ({ authorized: true, authType: 'admin' }),
            handlers: {
                async getQuota() {
                    throw new Error('SQLITE_ERROR: unable to open /var/lib/internal.db');
                },
                async listTags() {
                    return new Response(JSON.stringify({ error: 'D1_ERROR: /var/lib/secret.sqlite' }), { status: 500 });
                },
            },
        });
        const directContext = createContext(`${ORIGIN}/api/mcp`, { method: 'POST', env });
        const internal = await tools.get_quota.call(directContext, {});
        toolError(internal, /^Internal tool error\.$/);
        assert.equal(internal.content[0].text.includes('SQLITE_ERROR'), false);
        assert.equal(internal.content[0].text.includes('/var/lib/internal.db'), false);

        const upstream500 = await tools.list_tags.call(directContext, {});
        toolError(upstream500, /^Internal tool error\.$/);
        assert.equal(upstream500.content[0].text.includes('D1_ERROR'), false);
    });

    it('lists enabled or all channels, gets the directory tree and reads index quota', async () => {
        await seed(photo('album/nested/photo.png'));
        await putConfig('upload', { telegram: { channels: [{ name: 'disabled', enabled: false }] } });
        assert.deepEqual((await run('list_channels')).cfr2, [{ name: 'R2_env', type: 'CloudflareR2' }]);
        assert.deepEqual((await run('list_channels')).telegram, []);
        assert.deepEqual((await run('list_channels', { includeDisabled: true })).telegram, [{ name: 'disabled', type: 'TelegramNew' }]);
        const { tree } = await run('get_directory_tree');
        assert.equal(tree.children[0].children[0].path, 'album/nested/');

        const quotaStats = { R2_env: { usedMB: 1, fileCount: 1 } };
        await db.put('manage@index@meta', JSON.stringify({ channelStats: quotaStats, totalSizeMB: 1, totalCount: 1 }));
        assert.deepEqual(await run('get_quota'), { success: true, quotaStats, totalSizeMB: 1, totalCount: 1 });
    });

    it('respects random image enablement, allowed directories and content/orientation filters', async () => {
        await seed(photo('album/photo.png', { Width: 800, Height: 400 }));
        toolError(await call('get_random_file'), /^HTTP 403:.*Random is disabled/);
        await putConfig('others', { randomImageAPI: { enabled: true, allowedDir: 'album' } });
        const filters = { dir: 'album', content: ['image'], orientation: 'landscape' };
        assert.deepEqual(await run('get_random_file', filters), { url: `${ORIGIN}/file/album/photo.png` });
        assert.deepEqual(await run('get_random_file', { ...filters, type: 'path' }), { url: '/file/album/photo.png' });
        assert.deepEqual(await run('get_random_file', { ...filters, orientation: 'portrait' }), {});
        toolError(await call('get_random_file', { dir: 'other' }), /^HTTP 403:.*Directory not allowed/);
        toolError(await call('get_random_file', { ...filters, type: 'img' }), /Random file type must be url or path/);
    });

    it('preserves the status and message of upstream JSON and plain-text errors', async () => {
        toolError(await call('list_tags', { limit: 0 }), /^HTTP 400:.*Limit must be between 1 and 100/);
        toolError(await call('update_file_metadata', { fileId: 'file.png', expiresAt: 1 }), /^HTTP 400:.*future timestamp/);
        const { externalUrl, ...incomplete } = EXTERNAL_UPLOAD;
        toolError(await call('upload_file', incomplete), /^HTTP 400: Error: No url provided/);
    });

    it('dispatches the generated Worker route through the root and API middleware', async () => {
        const { default: worker } = await import('../deploy/worker/index.js');
        const handler = context => worker.fetch(context.request, context.env, context);
        const response = await request(rpc('ping'), { handler });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
        assert.equal(env.SERVER_RUNTIME, 'worker');
        assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 1, result: {} });
    });
});
