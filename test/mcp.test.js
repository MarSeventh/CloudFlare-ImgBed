import assert from 'node:assert/strict';
import { createContext } from './helpers/context.js';
import { memoryDatabase } from './helpers/loadFunction.js';

const ORIGIN = 'https://img.test';
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const MANAGE_TOOLS = [
    'update_file_metadata', 'rename_file', 'move_file', 'get_file_tags',
    'update_file_tags', 'list_tags', 'get_quota',
];
const TOOL_NAMES = [
    'upload_file', 'list_files', 'get_file_info', 'delete_file', 'delete_files',
    ...MANAGE_TOOLS, 'list_channels', 'get_directory_tree', 'get_random_file',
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
    let onRequest, createMcpTools;
    let db, env, objects, previousCaches;

    before(async () => {
        await import('../deploy/server/register.mjs');
        ({ onRequest } = await import('../functions/api/mcp.js'));
        ({ createMcpTools } = await import('../functions/utils/mcp/tools.js'));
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
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
        assert.equal(response.headers.get('Cache-Control'), 'private, no-store, max-age=0');
        assert.equal(response.headers.has('Mcp-Session-Id'), false);
        return response;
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
        const preflight = await request(undefined, { method: 'OPTIONS' });
        assert.equal(preflight.status, 204);
        assert.equal(await preflight.text(), '');
        assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'POST, GET, DELETE, OPTIONS');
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

    it('negotiates all supported versions and falls back to 2025-03-26', async () => {
        for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2099-01-01', undefined]) {
            const response = await request(rpc('initialize', { protocolVersion: version }, 'init'));
            assert.equal(response.status, 200);
            assert.match(response.headers.get('Content-Type'), /^application\/json/);
            assert.deepEqual(await response.json(), {
                jsonrpc: '2.0', id: 'init', result: {
                    protocolVersion: version && version !== '2099-01-01' ? version : '2025-03-26',
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'cloudflare-imgbed', version: '1.0.0' },
                },
            });
        }
    });

    it('returns empty 202 responses for single and batched notifications', async () => {
        const noId = { jsonrpc: '2.0', method: 'notifications/custom', params: {} };
        const toolWithoutId = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'upload_file', arguments: EXTERNAL_UPLOAD } };
        for (const message of [INITIALIZED, noId, [INITIALIZED, noId, toolWithoutId]]) {
            const response = await request(message);
            assert.equal(response.status, 202);
            assert.equal(await response.text(), '');
        }
        assert.equal(await db.getWithMetadata('external.png'), null);
    });

    it('answers ping before initialization and advertises all 15 tool schemas', async () => {
        const ping = await request(rpc('ping', undefined, 0));
        assert.deepEqual(await ping.json(), { jsonrpc: '2.0', result: {}, id: 0 });
        const list = await request(rpc('tools/list'), { headers: { 'Mcp-Protocol-Version': '2025-06-18' } });
        const { result: { tools } } = await list.json();
        assert.deepEqual(tools.map(({ name }) => name).sort(), [...TOOL_NAMES].sort());
        for (const tool of tools) {
            assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name']);
            assert.ok(tool.description);
            assert.equal(tool.inputSchema.type, 'object');
        }
    });

    it('returns batch responses only for requests and malformed entries', async () => {
        const response = await request([
            rpc('ping', undefined, 'first'), INITIALIZED, null, rpc('ping', undefined, null),
            rpc('unknown', {}, 8),
        ]);
        assert.equal(response.status, 200);
        const batch = await response.json();
        assert.deepEqual(batch.map(({ id }) => id), ['first', null, null, 8]);
        assert.deepEqual(batch.map(({ error }) => error?.code), [undefined, -32600, undefined, -32601]);
        const single = await request([rpc('ping')]);
        assert.deepEqual(await single.json(), [{ jsonrpc: '2.0', result: {}, id: 1 }]);
    });

    it('reports malformed JSON, invalid requests, unknown methods and invalid tool parameters', async () => {
        const malformed = await request('{', { raw: true });
        assert.equal(malformed.status, 400);
        assert.equal((await malformed.json()).error.code, -32700);
        for (const payload of [[], null, 'ping', {}, rpc('ping', false), rpc('ping', {}, true)]) {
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

    it('keeps each unconfigured scope open and checks configured scopes at tool invocation', async () => {
        env.BASIC_USER = 'admin';
        assert.equal((await run('upload_file', EXTERNAL_UPLOAD)).src, `${ORIGIN}/file/external.png`);
        toolError(await call('list_files'), /^Unauthorized:/);

        delete env.BASIC_USER;
        env.AUTH_CODE = 'user-code';
        assert.equal((await run('list_files')).totalCount, 1);
        toolError(await call('upload_file', EXTERNAL_UPLOAD), /^HTTP 401: Unauthorized/);
    });

    it('keeps upload, list, delete and manage API token permissions independent', async () => {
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
        await putConfig('security', { apiTokens: { tokens: Object.fromEntries(permissions.map(permission => [
            permission, { token: `${permission}-token`, permissions: [permission] },
        ])) } });
        const token = permission => ({ headers: { Authorization: `Bearer ${permission}-token` } });
        for (const [required, tools] of Object.entries(calls)) {
            for (const [name, args] of tools) {
                for (const other of permissions.filter(permission => permission !== required)) {
                    toolError(await call(name, args, token(other)), /^(?:Unauthorized:|HTTP 401: Unauthorized)/);
                }
                await run(name, args, token(required));
            }
        }
    });

    it('preserves authCode sources and priority while denying all management tools', async () => {
        configureAuth();
        const options = {
            query: '?authCode=user%2Dcode',
            headers: { authCode: 'wrong', Referer: `${ORIGIN}/?authCode=wrong`, Cookie: 'authCode=wrong' },
        };
        await run('upload_file', EXTERNAL_UPLOAD, options);
        for (const headers of [
            { authCode: 'user-code' },
            { Referer: `${ORIGIN}/?authCode=user-code` },
            { Cookie: 'authCode=user%2Dcode' },
        ]) {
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

    it('keeps settings records outside file tool operations', async () => {
        await putConfig('others', {});
        const key = 'manage@sysConfig@others';
        toolError(await call('delete_file', { fileId: key }), /Invalid file ID/);
        toolError(await call('delete_files', { fileIds: [` /${key} `] }), /Invalid file ID/);
        assert.equal(await db.get(key), '{}');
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
