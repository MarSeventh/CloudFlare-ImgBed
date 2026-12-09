import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';
import { createDatabaseAdapter } from '../functions/utils/databaseAdapter.js';
import { buildExpiryMarkerKey, EXPIRY_MARKER_PREFIX } from '../functions/utils/fileExpiryHelpers.js';
import * as batchTools from '../functions/utils/deleteBatch.js';

describe('delete files', () => {
    let fixture, single, batch;

    beforeEach(async () => {
        fixture = await managementFixture();
        const db = createDatabaseAdapter({ img_url: fixture.db });
        fixture.mocks.getDatabase = () => db;
        // The real request budget; the service's own imports are not needed for it
        ({ getSubrequestBudget: fixture.mocks.getSubrequestBudget } = await loadFunction('functions/utils/fileExpiryService.js'));
        const seed = fixture.seed;
        fixture.seed = async files => {
            await seed(files);
            for (const file of files) {
                await db.put(file.id, file.value ?? 'record-value', { metadata: file.metadata });
            }
        };
        single = await loadFunction('functions/api/manage/delete/[[path]].js', fixture.mocks);
        batch = await loadFunction('functions/api/manage/delete/batch.js', { ...fixture.mocks, ...batchTools, ...single });
    });

    function context(id, options = {}) {
        return createContext(`https://test/api/manage/delete/${id}`, {
            method: 'DELETE', env: fixture.env, params: { path: encodeURIComponent(id.replaceAll('/', ',')) }, ...options,
        });
    }

    it('deletes the R2 object, database record and index entry and invalidates caches', async () => {
        const id = '相册/photo.png';
        const expiresAt = Date.now() + 86400000;
        const marker = buildExpiryMarkerKey(expiresAt, id);
        await fixture.seed([{ id, metadata: { Channel: 'CloudflareR2', FileType: 'image/png', ExpiresAt: expiresAt } }]);
        assert.ok(fixture.db.records.has(marker));
        const ctx = context(id);
        const response = await single.onRequest(ctx);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { success: true, fileId: id, existed: true });
        assert.equal(fixture.objects.has(id), false);
        assert.equal(await fixture.db.getWithMetadata(id), null);
        assert.equal(fixture.db.records.has(marker), false);
        const index = await fixture.readFiles(ctx);
        assert.equal(index.success, true);
        assert.deepEqual(index.files, []);
        assert.deepEqual(fixture.purges, [
            ['file', `https://test/file/${id}`], ['random', 'https://test', '相册'], ['public', 'https://test', '相册'],
        ]);
    });

    it('keeps repeated deletion idempotent when the record no longer exists', async () => {
        await fixture.seed([]);
        for (let attempt = 0; attempt < 2; attempt++) {
            const ctx = context('missing.png');
            const response = await single.onRequest(ctx);
            assert.equal(response.status, 200);
            const body = await response.json();
            assert.equal(body.success, true);
            assert.equal(body.existed, false);
            assert.deepEqual((await fixture.readFiles(ctx)).files, []);
        }
        assert.deepEqual(fixture.purges, []);
    });

    it('removes stale index entries even when the record no longer exists', async () => {
        // 记录缺失时，删除请求也应清理残留索引并返回 existed=false。
        await fixture.seed([]);
        // 直接向索引注入残留条目
        await fixture.db.put('manage@index@meta', JSON.stringify({ chunkCount: 1, totalCount: 1, lastUpdated: Date.now() }));
        await fixture.db.put('manage@index_0', JSON.stringify([{ id: 'ghost.png', metadata: { FileName: 'ghost.png' } }]));
        const ctx = context('ghost.png');
        const response = await single.onRequest(ctx);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).existed, false);
        await Promise.all(ctx.backgroundTasks);
        const index = await fixture.readFiles(ctx);
        assert.deepEqual(index.files, [], 'stale index entry should be removed');
    });

    it('reports per-item existed in batch responses and separates missing ids', async () => {
        const expiresAt = Date.now() + 86400000;
        await fixture.seed(['real.png', 'missing.png'].map(id => ({ id, metadata: { Channel: 'CloudflareR2', FileType: 'image/png', ExpiresAt: expiresAt } })));
        await fixture.db.delete('missing.png');
        const payload = { fileIds: ['real.png', 'missing.png'] };
        const ctx = createContext('https://test/api/manage/delete/batch', {
            method: 'POST', env: fixture.env, body: JSON.stringify(payload),
        });
        Object.defineProperty(ctx.request, 'json', { value: async () => payload });
        const response = await batch.onRequest(ctx);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.deleted, ['real.png', 'missing.png']);
        assert.deepEqual(body.missing, ['missing.png']);
        assert.deepEqual(body.failed, []);
        assert.equal(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, 'real.png')), false);
        const detail = body.details.find((item) => item.fileId === 'missing.png');
        assert.equal(detail.success, true);
        assert.equal(detail.existed, false);
        assert.deepEqual((await fixture.readFiles(ctx)).files, []);
    });

    it('preserves folder deletion results and cleans missing records from nested indexes', async () => {
        const ids = ['album/real.png', 'album/missing.png', 'album/sub/failed.png'];
        const expiresAt = Date.now() + 86400000;
        await fixture.seed(ids.map(id => ({ id, metadata: { Channel: 'CloudflareR2', ExpiresAt: expiresAt } })));
        await fixture.db.delete('album/missing.png');
        const remove = fixture.env.img_r2.delete;
        fixture.env.img_r2.delete = async id => {
            if (id.endsWith('failed.png')) throw new Error('storage unavailable');
            await remove(id);
        };
        const route = await loadFunction('functions/api/manage/delete/[[path]].js', fixture.mocks, {
            fetch: async request => {
                const folder = new URL(request.url).searchParams.get('dir');
                return Response.json(folder === 'album'
                    ? { files: ids.slice(0, 2).map(name => ({ name })), directories: ['album/sub'] }
                    : { files: [{ name: ids[2] }], directories: [] });
            },
        });
        const ctx = createContext('https://test/api/manage/delete/album?folder=true', {
            method: 'DELETE', env: fixture.env, params: { path: 'album' },
        });
        const response = await route.onRequest(ctx);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true); // Folder traversal completed; per-file failures are reported separately.
        assert.deepEqual(body.deleted, ids.slice(0, 2));
        assert.deepEqual(body.failed, [ids[2]]);
        assert.deepEqual(body.missing, [ids[1]]);
        assert.deepEqual(body.details.map(({ success, existed }) => [success, existed]), [[true, true], [true, false], [false, true]]);
        assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), [ids[2]]);
        assert.equal(fixture.objects.has(ids[2]), true);
        assert.equal(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, ids[0])), false);
        assert.equal(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, ids[2])), true);
    });

    it('retains the record and index when R2 deletion throws', async () => {
        const expiresAt = Date.now() + 86400000;
        await fixture.seed([{ id: 'photo.png', metadata: { Channel: 'CloudflareR2', ExpiresAt: expiresAt } }]);
        fixture.env.img_r2.delete = async () => { throw new Error('storage unavailable'); };
        const ctx = context('photo.png');
        const response = await single.onRequest(ctx);
        assert.equal(response.status, 400);
        assert.equal((await response.json()).success, false);
        assert.notEqual(await fixture.db.getWithMetadata('photo.png'), null);
        assert.equal(fixture.objects.has('photo.png'), true);
        assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), ['photo.png']);
        assert.deepEqual(fixture.purges, []);
        assert.ok(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, 'photo.png')));
    });

    it('keeps deletion successful and updates the index when removing the expiry marker fails', async () => {
        const id = 'photo.png';
        const expiresAt = Date.now() + 86400000;
        const marker = buildExpiryMarkerKey(expiresAt, id);
        await fixture.seed([{ id, metadata: { Channel: 'CloudflareR2', ExpiresAt: expiresAt } }]);
        const remove = fixture.db.delete.bind(fixture.db);
        fixture.db.delete = async key => {
            if (key === marker) throw new Error('kv unavailable');
            return remove(key);
        };
        const ctx = context(id);
        const response = await single.onRequest(ctx);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).existed, true);
        assert.equal(fixture.objects.has(id), false);
        assert.equal(await fixture.db.getWithMetadata(id), null);
        assert.deepEqual((await fixture.readFiles(ctx)).files, []);
        assert.ok(fixture.db.records.has(marker));
        assert.ok(fixture.purges.some(([kind]) => kind === 'file'));
    });

    it('preserves the expiry marker if deleting the file record fails', async () => {
        const id = 'photo.png';
        const expiresAt = Date.now() + 86400000;
        const marker = buildExpiryMarkerKey(expiresAt, id);
        await fixture.seed([{ id, metadata: { Channel: 'CloudflareR2', ExpiresAt: expiresAt } }]);
        const remove = fixture.db.delete.bind(fixture.db);
        fixture.db.delete = async key => {
            if (key === id) throw new Error('kv unavailable');
            return remove(key);
        };
        const ctx = context(id);
        const response = await single.onRequest(ctx);
        assert.equal(response.status, 400);
        assert.notEqual(await fixture.db.getWithMetadata(id), null);
        assert.ok(fixture.db.records.has(marker));
        assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), [id]);
    });

    it('preserves the record, marker and index when the storage channel returns false', async () => {
        const id = 'photo.png';
        const expiresAt = Date.now() + 86400000;
        await fixture.seed([{ id, metadata: { Channel: 'WebDAV', WebDAVFilePath: id, ExpiresAt: expiresAt } }]);
        const route = await loadFunction('functions/api/manage/delete/[[path]].js', {
            ...fixture.mocks,
            resolveWebDAVCredentials: async () => ({ baseUrl: 'https://storage.test', filePath: id }),
            WebDAVAPI: class { async deleteFile() { return false; } },
        });
        const ctx = context(id);
        assert.equal((await route.onRequest(ctx)).status, 400);
        assert.notEqual(await fixture.db.getWithMetadata(id), null);
        assert.ok(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, id)));
        assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), [id]);
    });

    describe('Discord messages', () => {
        const chunks = [
            { index: 0, messageId: '1001', size: 8, fileName: 'big.png.part000' },
            { index: 1, messageId: '1002', size: 4, fileName: 'big.png.part001' },
        ];
        const chunked = (value, extra = {}) => ({
            id: 'big.png', value: JSON.stringify(value), metadata: { Channel: 'Discord', IsChunked: true, ...extra },
        });

        async function discordRoute(results = {}) {
            const calls = [];
            const route = await loadFunction('functions/api/manage/delete/[[path]].js', {
                ...fixture.mocks,
                resolveDiscordCredentials: async (db, env, metadata) => ({
                    botToken: 'token', channelId: 'channel', messageId: metadata.DiscordMessageId,
                }),
                DiscordAPI: class {
                    async deleteMessage(channelId, messageId) {
                        calls.push([channelId, messageId]);
                        return results[messageId] ?? true;
                    }
                },
            });
            return { route, calls };
        }

        // The real Discord client over mocked HTTP: replies are taken in order and every request is recorded
        async function realClientRoute(replies) {
            const { DiscordAPI } = await import('../functions/utils/storage/discordAPI.js');
            const requests = [];
            const route = await loadFunction('functions/api/manage/delete/[[path]].js', {
                ...fixture.mocks,
                resolveDiscordCredentials: async () => ({ botToken: 'token', channelId: 'channel' }),
                DiscordAPI,
            });
            const previousFetch = globalThis.fetch;
            globalThis.fetch = async (url, init) => {
                requests.push(`${init.method} ${new URL(url).pathname.split('/').pop()}`);
                const [status, body, headers] = replies.shift();
                return new Response(body && JSON.stringify(body), { status, headers });
            };
            return { route, requests, restore: () => { globalThis.fetch = previousFetch; } };
        }

        async function assertKept(ctx, expiresAt) {
            assert.notEqual(await fixture.db.getWithMetadata('big.png'), null);
            if (expiresAt) assert.ok(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, 'big.png')));
            assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), ['big.png']);
        }

        it('deletes a single-message file by its message ID', async () => {
            await fixture.seed([{ id: 'small.png', metadata: { Channel: 'Discord', DiscordMessageId: '1000' } }]);
            const { route, calls } = await discordRoute();
            const ctx = context('small.png');
            assert.equal((await route.onRequest(ctx)).status, 200);
            assert.deepEqual(calls, [['channel', '1000']]);
            assert.equal(await fixture.db.getWithMetadata('small.png'), null);
            assert.deepEqual((await fixture.readFiles(ctx)).files, []);
        });

        for (const [label, extra] of [['with', { TotalChunks: 2 }], ['without', {}]]) {
            it(`deletes every chunk message of a chunked file ${label} a stored chunk count, then its record and index entry`, async () => {
                const expiresAt = Date.now() + 86400000;
                await fixture.seed([chunked([chunks[1], chunks[0]], { ...extra, ExpiresAt: expiresAt })]);
                const { route, calls } = await discordRoute();
                const ctx = context('big.png');
                const response = await route.onRequest(ctx);
                assert.equal(response.status, 200);
                assert.deepEqual(await response.json(), { success: true, fileId: 'big.png', existed: true });
                assert.deepEqual(calls.map(([, messageId]) => messageId).sort(), ['1001', '1002']);
                assert.ok(calls.every(([channelId]) => channelId === 'channel'));
                assert.equal(await fixture.db.getWithMetadata('big.png'), null);
                assert.equal(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, 'big.png')), false);
                assert.deepEqual((await fixture.readFiles(ctx)).files, []);
            });
        }

        it('keeps the record after a later chunk fails, and finishes on retry when the earlier message is already gone', async () => {
            const expiresAt = Date.now() + 86400000;
            await fixture.seed([chunked(chunks, { TotalChunks: 2, ExpiresAt: expiresAt })]);
            const first = await realClientRoute([[204], [500]]);
            try {
                const ctx = context('big.png');
                assert.equal((await first.route.onRequest(ctx)).status, 400);
                assert.deepEqual(first.requests, ['DELETE 1001', 'DELETE 1002']);
                await assertKept(ctx, expiresAt);
            } finally {
                first.restore();
            }

            const retry = await realClientRoute([[404, { code: 10008, message: 'Unknown Message' }], [204]]);
            try {
                const ctx = context('big.png');
                assert.equal((await retry.route.onRequest(ctx)).status, 200);
                assert.deepEqual(retry.requests, ['DELETE 1001', 'DELETE 1002']);
                assert.equal(await fixture.db.getWithMetadata('big.png'), null);
                assert.equal(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, 'big.png')), false);
                assert.deepEqual((await fixture.readFiles(ctx)).files, []);
            } finally {
                retry.restore();
            }
        });

        it('keeps a file uploaded at the same ID while the old chunk messages are being deleted', async () => {
            const expiresAt = Date.now() + 86400000;
            await fixture.seed([chunked(chunks, { TotalChunks: 2, ExpiresAt: expiresAt })]);
            const replacementExpiresAt = expiresAt + 3600000;
            const replacement = chunked([{ index: 0, messageId: '9000' }, { index: 1, messageId: '9001' }],
                { TotalChunks: 2, ExpiresAt: replacementExpiresAt });
            const calls = [];
            let release;
            const held = new Promise(resolve => { release = resolve; });
            let started;
            const firstDelete = new Promise(resolve => { started = resolve; });
            const route = await loadFunction('functions/api/manage/delete/[[path]].js', {
                ...fixture.mocks,
                resolveDiscordCredentials: async () => ({ botToken: 'token', channelId: 'channel' }),
                DiscordAPI: class {
                    async deleteMessage(channelId, messageId) {
                        calls.push(messageId);
                        if (calls.length === 1) {
                            started();
                            await held;
                        }
                        return true;
                    }
                },
            });
            const ctx = context('big.png');
            const pending = route.onRequest(ctx);
            await firstDelete;
            // A new upload takes the same ID while the first old chunk DELETE is still pending
            await fixture.seed([replacement]);
            release();
            const response = await pending;
            assert.equal(response.status, 400);
            assert.equal((await response.json()).success, false);
            assert.deepEqual(calls, ['1001', '1002']);
            assert.equal((await fixture.db.getWithMetadata('big.png')).value, replacement.value);
            assert.ok(fixture.db.records.has(buildExpiryMarkerKey(replacementExpiresAt, 'big.png')));
            assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), ['big.png']);
            assert.deepEqual(fixture.purges, []);
        });

        for (const [label, replies, status, requests] of [
            ['waits out a short rate limit and retries', [[204], [429, { retry_after: 0 }], [204]], 200, 3],
            ['gives up after repeated rate limits', [[204], [429, { retry_after: 0 }], [429, { retry_after: 0 }], [429, { retry_after: 0 }]], 400, 4],
            ['does not wait out a long rate limit', [[204], [429, { retry_after: 60 }]], 400, 2],
            ['does not retry a rate limit without a delay', [[204], [429]], 400, 2],
            ['does not retry a rate limit with an empty delay header', [[204], [429, null, { 'Retry-After': '' }]], 400, 2],
            ['waits out a short delay given only in the header', [[204], [429, null, { 'Retry-After': '0' }], [204]], 200, 3],
            ['does not retry a rate limit with a non-number delay', [[204], [429, { retry_after: false }]], 400, 2],
        ]) {
            it(`${label} when deleting a chunk message`, async () => {
                await fixture.seed([chunked(chunks, { TotalChunks: 2 })]);
                const client = await realClientRoute(replies);
                try {
                    const ctx = context('big.png');
                    assert.equal((await client.route.onRequest(ctx)).status, status);
                    assert.equal(client.requests.length, requests);
                    assert.equal(await fixture.db.getWithMetadata('big.png') === null, status === 200);
                } finally {
                    client.restore();
                }
            });
        }

        for (const [label, value, extra] of [
            ['invalid JSON', 'not-json'],
            ['a chunk list that is not an array', { 0: chunks[0] }],
            ['an empty chunk list', []],
            ['fewer chunks than its stored chunk count', chunks, { TotalChunks: 3 }],
            ['a stored chunk count of zero', [chunks[0]], { TotalChunks: 0 }],
            ['a stored chunk count that is not a number', chunks, { TotalChunks: 'two' }],
            ['a stored chunk count of true', [chunks[0]], { TotalChunks: true }],
            ['a duplicated message ID', [...chunks, { ...chunks[1], index: 2 }], { TotalChunks: 3 }],
            ['a chunk without a message ID', [chunks[0], { index: 1, size: 1 }]],
            ['a non-string message ID', [chunks[0], { ...chunks[1], messageId: 1002 }]],
            ['a message ID that is not a Discord ID', [chunks[0], { ...chunks[1], messageId: 'message' }]],
        ]) {
            it(`keeps a chunked record with ${label} without calling Discord`, async () => {
                const expiresAt = Date.now() + 86400000;
                const file = chunked(value, { ...extra, ExpiresAt: expiresAt });
                if (typeof value === 'string') file.value = value;
                await fixture.seed([file]);
                const { route, calls } = await discordRoute();
                const ctx = context('big.png');
                assert.equal((await route.onRequest(ctx)).status, 400);
                assert.deepEqual(calls, []);
                await assertKept(ctx, expiresAt);
            });
        }

        describe('the request budget', () => {
            const manyChunks = count => Array.from({ length: count }, (_, index) => ({ index, messageId: `${2000 + index}` }));
            const chunkedFile = (id, count, expiresAt) => ({
                id, value: JSON.stringify(manyChunks(count)), metadata: { Channel: 'Discord', IsChunked: true, TotalChunks: count, ExpiresAt: expiresAt },
            });

            // The real Discord client with every DELETE answered 204 and recorded; folder listings come from `listing`
            async function budgetRoute(listing) {
                const { DiscordAPI } = await import('../functions/utils/storage/discordAPI.js');
                const requests = [];
                const route = await loadFunction('functions/api/manage/delete/[[path]].js', {
                    ...fixture.mocks,
                    resolveDiscordCredentials: async (db, env, metadata) => ({
                        botToken: 'token', channelId: 'channel', messageId: metadata.DiscordMessageId,
                    }),
                    DiscordAPI,
                }, { fetch: async () => Response.json(listing) });
                const previousFetch = globalThis.fetch;
                globalThis.fetch = async (url, init) => {
                    requests.push(`${init.method} ${new URL(url).pathname.split('/').pop()}`);
                    return new Response(null, { status: 204 });
                };
                return { route, requests, restore: () => { globalThis.fetch = previousFetch; } };
            }

            it('refuses a chunked file with more parts than the default budget without calling Discord', async () => {
                const expiresAt = Date.now() + 86400000;
                await fixture.seed([chunkedFile('big.png', 51, expiresAt)]);
                const client = await budgetRoute();
                try {
                    const ctx = context('big.png');
                    assert.equal((await client.route.onRequest(ctx)).status, 400);
                    assert.deepEqual(client.requests, []);
                    await assertKept(ctx, expiresAt);
                } finally {
                    client.restore();
                }
            });

            it('deletes a chunked file whose parts fit the default budget', async () => {
                await fixture.seed([chunkedFile('big.png', 45)]);
                const client = await budgetRoute();
                try {
                    const ctx = context('big.png');
                    assert.equal((await client.route.onRequest(ctx)).status, 200);
                    assert.equal(client.requests.length, 45);
                    assert.equal(await fixture.db.getWithMetadata('big.png'), null);
                } finally {
                    client.restore();
                }
            });

            it('does not limit chunk messages on the Node runtime (Docker)', async () => {
                fixture.env.SERVER_RUNTIME = 'node';
                await fixture.seed([chunkedFile('big.png', 51)]);
                const client = await budgetRoute();
                try {
                    assert.equal((await client.route.onRequest(context('big.png'))).status, 200);
                    assert.equal(client.requests.length, 51);
                    assert.equal(await fixture.db.getWithMetadata('big.png'), null);
                } finally {
                    client.restore();
                }
            });

            it('still deletes a later file in a folder after refusing a file that does not fit', async () => {
                const expiresAt = Date.now() + 86400000;
                const ids = ['album/big.png', 'album/small.png'];
                await fixture.seed([
                    chunkedFile(ids[0], 51, expiresAt),
                    { id: ids[1], metadata: { Channel: 'Discord', DiscordMessageId: '900' } },
                ]);
                const client = await budgetRoute({ files: ids.map(name => ({ name })), directories: [] });
                try {
                    const ctx = createContext('https://test/api/manage/delete/album?folder=true', {
                        method: 'DELETE', env: fixture.env, params: { path: 'album' },
                    });
                    const body = await (await client.route.onRequest(ctx)).json();
                    assert.deepEqual(body.deleted, [ids[1]]);
                    assert.deepEqual(body.failed, [ids[0]]);
                    assert.deepEqual(client.requests, ['DELETE 900']);
                    assert.equal(await fixture.db.getWithMetadata(ids[1]), null);
                    assert.notEqual(await fixture.db.getWithMetadata(ids[0]), null);
                    assert.ok(fixture.db.records.has(buildExpiryMarkerKey(expiresAt, ids[0])));
                    assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), [ids[0]]);
                } finally {
                    client.restore();
                }
            });

            // Every file in the request is counted for one storage request up front; a chunked file only gets the
            // requests for its other parts when they fit what is left
            const ordinaryFile = (id, messageId) => ({ id, metadata: { Channel: 'Discord', DiscordMessageId: messageId } });
            const folderContext = () => createContext('https://test/api/manage/delete/album?folder=true', {
                method: 'DELETE', env: fixture.env, params: { path: 'album' },
            });

            // Deletes `ids` through the folder or the concurrent batch route and returns the response body
            async function deleteMany(client, mode, ids) {
                if (mode === 'folder') return (await client.route.onRequest(folderContext())).json();
                const batchRoute = await loadFunction('functions/api/manage/delete/batch.js', { ...fixture.mocks, ...batchTools, ...client.route });
                const payload = { fileIds: ids };
                const ctx = createContext('https://test/api/manage/delete/batch', {
                    method: 'POST', env: fixture.env, body: JSON.stringify(payload),
                });
                Object.defineProperty(ctx.request, 'json', { value: async () => payload });
                return (await batchRoute.onRequest(ctx)).json();
            }

            // The real route with folder listings answered by `listing(request)`
            async function folderRoute(listing) {
                return loadFunction('functions/api/manage/delete/[[path]].js', {
                    ...fixture.mocks,
                    resolveDiscordCredentials: async (db, env, metadata) => ({
                        botToken: 'token', channelId: 'channel', messageId: metadata.DiscordMessageId,
                    }),
                    DiscordAPI: (await import('../functions/utils/storage/discordAPI.js')).DiscordAPI,
                }, { fetch: listing });
            }

            it('deletes each folder\'s files before listing its subfolders (Node)', async () => {
                fixture.env.SERVER_RUNTIME = 'node';
                const ids = ['album/small.png', 'album/sub/other.png'];
                await fixture.seed([ordinaryFile(ids[0], '900'), ordinaryFile(ids[1], '901')]);
                const client = await budgetRoute();
                let release;
                const childListed = new Promise(resolve => { release = resolve; });
                let childRequested;
                const childStarted = new Promise(resolve => { childRequested = resolve; });
                try {
                    const route = await folderRoute(async request => {
                        if (new URL(request.url).searchParams.get('dir') === 'album') {
                            return Response.json({ files: [{ name: ids[0] }], directories: ['album/sub'] });
                        }
                        childRequested();
                        await childListed;
                        return Response.json({ files: [{ name: ids[1] }], directories: [] });
                    });
                    const pending = route.onRequest(folderContext());
                    await childStarted;
                    // The parent folder's file is already gone while the subfolder listing is still pending
                    assert.equal(await fixture.db.getWithMetadata(ids[0]), null);
                    release();
                    assert.equal((await pending).status, 200);
                    assert.equal(await fixture.db.getWithMetadata(ids[1]), null);
                } finally {
                    release();
                    client.restore();
                }
            });

            it('deletes files folder by folder when listings and deletions share a capped number of requests', async () => {
                // Cloudflare-like cap of 50 requests shared by listings and Discord DELETEs: a root file and 50
                // subfolders with one file each; folder by folder, 25 files are deleted before the cap is reached
                const subfolders = Array.from({ length: 50 }, (_, index) => `album/s${index}`);
                const ids = ['album/root.png', ...subfolders.map(dir => `${dir}/file.png`)];
                await fixture.seed(ids.map((id, index) => ordinaryFile(id, `${900 + index}`)));
                let calls = 0;
                const charge = () => {
                    if (++calls > 50) throw new Error('Too many subrequests');
                };
                const client = await budgetRoute();
                const discordFetch = globalThis.fetch;
                globalThis.fetch = async (url, init) => {
                    charge();
                    return discordFetch(url, init);
                };
                try {
                    const route = await folderRoute(async request => {
                        charge();
                        const dir = new URL(request.url).searchParams.get('dir');
                        return dir === 'album'
                            ? Response.json({ files: [{ name: ids[0] }], directories: subfolders })
                            : Response.json({ files: [{ name: `${dir}/file.png` }], directories: [] });
                    });
                    assert.equal((await route.onRequest(folderContext())).status, 400);
                    assert.equal(client.requests.length, 25);
                    assert.equal(await fixture.db.getWithMetadata(ids[0]), null);
                    const remaining = await Promise.all(ids.map(id => fixture.db.getWithMetadata(id)));
                    assert.equal(remaining.filter(record => record === null).length, 25);
                } finally {
                    client.restore();
                }
            });

            it('keeps a chunked file that was replaced at the same ID before its deferred deletion', async () => {
                const id = 'album/big.png';
                await fixture.seed([chunkedFile(id, 2)]);
                const replacement = {
                    id,
                    value: JSON.stringify([{ index: 0, messageId: '9000' }, { index: 1, messageId: '9001' }]),
                    metadata: { Channel: 'Discord', IsChunked: true, TotalChunks: 2 },
                };
                const client = await budgetRoute();
                try {
                    const route = await folderRoute(async request => {
                        if (new URL(request.url).searchParams.get('dir') === 'album') {
                            return Response.json({ files: [{ name: id }], directories: ['album/sub'] });
                        }
                        // A new upload takes the same ID while the subfolder is being listed
                        await fixture.seed([replacement]);
                        return Response.json({ files: [], directories: [] });
                    });
                    const body = await (await route.onRequest(folderContext())).json();
                    assert.deepEqual(body.deleted, []);
                    assert.deepEqual(body.failed, [id]);
                    assert.deepEqual(client.requests, []);
                    assert.equal((await fixture.db.getWithMetadata(id)).value, replacement.value);
                } finally {
                    client.restore();
                }
            });

            it('still deletes the files of folders listed before a subfolder listing fails, then reports the error', async () => {
                const ids = ['album/small.png', 'album/sub/other.png'];
                await fixture.seed([ordinaryFile(ids[0], '900'), ordinaryFile(ids[1], '901')]);
                const client = await budgetRoute();
                try {
                    const route = await folderRoute(async request => new URL(request.url).searchParams.get('dir') === 'album'
                        ? Response.json({ files: [{ name: ids[0] }], directories: ['album/sub'] })
                        : new Response('error', { status: 500 }));
                    assert.equal((await route.onRequest(folderContext())).status, 400);
                    assert.deepEqual(client.requests, ['DELETE 900']);
                    assert.equal(await fixture.db.getWithMetadata(ids[0]), null);
                    assert.notEqual(await fixture.db.getWithMetadata(ids[1]), null);
                } finally {
                    client.restore();
                }
            });

            it('handles a folder listing with more entries than a call can take as arguments', async () => {
                fixture.env.SERVER_RUNTIME = 'node';
                const files = Array.from({ length: 150000 }, (_, index) => ({ name: `album/${index}.png` }));
                const client = await budgetRoute({ files, directories: [] });
                const warn = console.warn;
                console.warn = () => {};
                try {
                    const response = await client.route.onRequest(folderContext());
                    assert.equal(response.status, 200);
                    assert.equal((await response.json()).missing.length, files.length);
                } finally {
                    console.warn = warn;
                    client.restore();
                }
            });

            for (const mode of ['folder', 'batch']) {
                const prefix = mode === 'folder' ? 'album/' : '';

                it(`in a ${mode}, refuses a chunked file whose parts would take the requests of the other files, and deletes those files`, async () => {
                    // Default budget 45: one 45-part file and six single-message files need 51 requests
                    const big = `${prefix}big.png`;
                    const small = ['1', '2', '3', '4', '5', '6'].map(n => `${prefix}${n}.png`);
                    await fixture.seed([chunkedFile(big, 45), ...small.map((id, index) => ordinaryFile(id, `90${index}`))]);
                    const client = await budgetRoute({ files: [big, ...small].map(name => ({ name })), directories: [] });
                    try {
                        const body = await deleteMany(client, mode, [big, ...small]);
                        assert.deepEqual([...body.deleted].sort(), [...small].sort());
                        assert.deepEqual(body.failed.map(item => item.fileId ?? item), [big]);
                        assert.deepEqual([...client.requests].sort(), small.map((id, index) => `DELETE 90${index}`).sort());
                        assert.notEqual(await fixture.db.getWithMetadata(big), null);
                    } finally {
                        client.restore();
                    }
                });

                // A folder request also spends one request on its listing
                const listings = mode === 'folder' ? 1 : 0;

                it(`in a ${mode}, deletes a chunked file and a single-message file when both fit the budget exactly`, async () => {
                    fixture.env.EXPIRY_CLEANUP_SUBREQUESTS = String(5 + listings);
                    const ids = [`${prefix}big.png`, `${prefix}small.png`];
                    await fixture.seed([chunkedFile(ids[0], 4), ordinaryFile(ids[1], '900')]);
                    const client = await budgetRoute({ files: ids.map(name => ({ name })), directories: [] });
                    try {
                        const body = await deleteMany(client, mode, ids);
                        assert.deepEqual([...body.deleted].sort(), [...ids].sort());
                        assert.equal(client.requests.length, 5);
                    } finally {
                        client.restore();
                    }
                });

                it(`in a ${mode}, refuses a chunked file one request over the budget and still deletes the single-message file`, async () => {
                    fixture.env.EXPIRY_CLEANUP_SUBREQUESTS = String(4 + listings);
                    const ids = [`${prefix}big.png`, `${prefix}small.png`];
                    await fixture.seed([chunkedFile(ids[0], 4), ordinaryFile(ids[1], '900')]);
                    const client = await budgetRoute({ files: ids.map(name => ({ name })), directories: [] });
                    try {
                        const body = await deleteMany(client, mode, ids);
                        assert.deepEqual(body.deleted, [ids[1]]);
                        assert.deepEqual(client.requests, ['DELETE 900']);
                        assert.notEqual(await fixture.db.getWithMetadata(ids[0]), null);
                    } finally {
                        client.restore();
                    }
                });
            }

            it('deletes every single-message file in a folder with more files than the budget', async () => {
                fixture.env.EXPIRY_CLEANUP_SUBREQUESTS = '4';
                const ids = ['1', '2', '3', '4', '5'].map(n => `album/${n}.png`);
                await fixture.seed(ids.map((id, index) => ordinaryFile(id, `90${index}`)));
                const client = await budgetRoute({ files: ids.map(name => ({ name })), directories: [] });
                try {
                    const body = await (await client.route.onRequest(folderContext())).json();
                    assert.deepEqual(body.deleted, ids);
                    assert.equal(client.requests.length, 5);
                } finally {
                    client.restore();
                }
            });
        });
    });

    it('recognizes native KV missing-record responses without attempting marker removal', async () => {
        const read = fixture.db.getWithMetadata.bind(fixture.db);
        fixture.db.getWithMetadata = async key => await read(key) ?? { value: null, metadata: null };
        const removed = [];
        const remove = fixture.db.delete.bind(fixture.db);
        fixture.db.delete = async key => { removed.push(key); return remove(key); };
        const response = await single.onRequest(context('missing.png'));
        assert.equal(response.status, 200);
        assert.equal((await response.json()).existed, false);
        assert.equal(removed.some(key => key.startsWith(EXPIRY_MARKER_PREFIX)), false);
        assert.deepEqual(fixture.purges, []);
    });

    it('deletes the configured S3 key rather than assuming it equals the public file ID', async () => {
        const commands = [];
        const route = await loadFunction('functions/api/manage/delete/[[path]].js', {
            ...fixture.mocks,
            resolveS3Credentials: async () => ({ bucketName: 'bucket', key: 'stored/key.png' }),
            createS3Client: () => ({ async send(command) { commands.push(command.input); } }),
            DeleteObjectCommand: class { constructor(input) { this.input = input; } },
        });
        await fixture.seed([{ id: 'public.png', metadata: { Channel: 'S3', S3FileKey: 'stored/key.png' } }]);
        const ctx = context('public.png');
        assert.equal((await route.onRequest(ctx)).status, 200);
        assert.deepEqual(commands, [{ Bucket: 'bucket', Key: 'stored/key.png' }]);
        assert.equal(await fixture.db.getWithMetadata('public.png'), null);
        assert.deepEqual((await fixture.readFiles(ctx)).files, []);
    });

    it('normalizes and deduplicates batch IDs, preserving failures and removing only successes from the index', async () => {
        await fixture.seed(['album/photo.png', 'docs/中文.txt', 'failed.png'].map(id => ({ id, metadata: { Channel: 'CloudflareR2' } })));
        const remove = fixture.env.img_r2.delete;
        fixture.env.img_r2.delete = async id => {
            if (id === 'failed.png') throw new Error('storage unavailable');
            await remove(id);
        };
        const ctx = context('batch', { method: 'POST', body: JSON.stringify({ fileIds: ['/album/photo.png/', 'album/photo.png', ' /docs/中文.txt/ ', 'failed.png'] }) });
        const response = await batch.onRequest(ctx);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, false);
        assert.deepEqual(body.deleted, ['album/photo.png', 'docs/中文.txt']);
        assert.deepEqual(body.missing, []); // 去重后无重复 id,全部真实存在
        assert.deepEqual(body.failed, [{ fileId: 'failed.png', error: 'Delete file failed' }]);
        assert.ok(body.details.length === 3);
        assert.equal(await fixture.db.getWithMetadata('album/photo.png'), null);
        assert.equal(await fixture.db.getWithMetadata('docs/中文.txt'), null);
        assert.notEqual(await fixture.db.getWithMetadata('failed.png'), null);
        assert.deepEqual((await fixture.readFiles(ctx)).files.map(file => file.id), ['failed.png']);
        assert.ok(fixture.purges.some(([kind, url]) => kind === 'file' && url === 'https://test/file/docs/%E4%B8%AD%E6%96%87.txt'));
    });

    it('rejects invalid batch requests before deleting anything', async () => {
        await fixture.seed([{ id: 'keep.png', metadata: { Channel: 'CloudflareR2' } }]);
        for (const [method, body, status] of [
            ['GET', undefined, 405], ['POST', '{', 400],
            ['POST', JSON.stringify({ fileIds: [] }), 400],
            ['POST', JSON.stringify({ fileIds: ['keep.png', 42] }), 400],
            ['POST', JSON.stringify({ fileIds: Array.from({ length: 501 }, (_, i) => `${i}.png`) }), 400],
        ]) {
            const ctx = context('batch', { method, body });
            assert.equal((await batch.onRequest(ctx)).status, status);
            assert.deepEqual(ctx.backgroundTasks, []);
        }
        assert.equal(fixture.objects.has('keep.png'), true);
        assert.notEqual(await fixture.db.getWithMetadata('keep.png'), null);
        assert.deepEqual(fixture.purges, []);
    });

    it('does not enqueue an index removal when every batch item fails', async () => {
        await fixture.seed([{ id: 'keep.png', metadata: { Channel: 'CloudflareR2' } }]);
        fixture.env.img_r2.delete = async () => { throw new Error('storage unavailable'); };
        const ctx = context('batch', { method: 'POST', body: JSON.stringify({ fileIds: ['keep.png'] }) });
        const response = await batch.onRequest(ctx);
        const result = await response.json();
        assert.equal(result.success, false);
        assert.deepEqual(result.deleted, []);
        assert.deepEqual(result.failed.map(file => file.fileId), ['keep.png']);
        assert.deepEqual(ctx.backgroundTasks, []);
    });
});
