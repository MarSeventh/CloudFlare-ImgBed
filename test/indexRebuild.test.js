import assert from 'node:assert/strict';
import { onRequest as config } from '../functions/api/manage/batch/index/config.js';
import { onRequest as chunk } from '../functions/api/manage/batch/index/chunk.js';
import { onRequest as finalize } from '../functions/api/manage/batch/index/finalize.js';
import { onRequest as filesByIP } from '../functions/api/manage/cusConfig/files.js';
import { readIndex, getIndexInfo, getDirectoryTree } from '../functions/utils/indexManager.js';
import { getDatabase } from '../functions/utils/databaseAdapter.js';
import { createContext } from './helpers/context.js';
import { memoryDatabase } from './helpers/loadFunction.js';

async function call(route, env, body) {
    const context = createContext('https://test/api/manage/batch/index', {
        env, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    });
    const response = await route(context);
    await Promise.all(context.backgroundTasks);
    return response.json();
}

describe('KV index updates', () => {
    it('paginates uploads by IP in both directions across KV chunks with and without directory summaries', async () => {
        const db = memoryDatabase();
        const ip = '2001:db8::1';
        const env = { img_url: db };
        const store = getDatabase(env);
        const files = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({
            id, metadata: { UploadIP: id === 'b' ? '192.0.2.1' : ip, TimeStamp: 5 - i }
        }));
        files[0].metadata.UploadAddress = 'newest';
        files[4].metadata.UploadAddress = 'oldest';
        await db.put('manage@index_0', JSON.stringify(files.slice(0, 3)));
        await db.put('manage@index_1', JSON.stringify(files.slice(3)));
        const url = 'https://test/api/manage/cusConfig/files?ip=' + encodeURIComponent(ip) + '&start=1&count=2';
        for (const directories of [undefined, [[['', 3]], [['', 2]]]]) {
            await db.put('manage@index@meta', JSON.stringify({ chunkCount: 2, totalCount: 5, directories }));
            assert.deepEqual(await store.listUploadIPs(0, 1), [{ ip, address: 'newest', count: 4 }]);
            assert.deepEqual(await store.listUploadIPs(1, 1), [{ ip: '192.0.2.1', address: '未知', count: 1 }]);
            for (const [suffix, ids] of [['', ['c', 'd']], ['&order=asc', ['d', 'c']]]) {
                const response = await filesByIP(createContext(url + suffix, { env }));
                const { data, total } = await response.json();
                assert.equal(total, 4);
                assert.deepEqual(data.map(file => file.id), ids);
            }
        }
        await store.index.record('remove', { fileId: 'a' });
        assert.deepEqual(await store.listUploadIPs(0, 1), [{ ip, address: '未知', count: 3 }]);
    });

    it('keeps merged changes when a quota refresh or rebuild sees a stale file listing', async () => {
        const db = memoryDatabase();
        const store = getDatabase({ img_url: db });
        const metadata = { TimeStamp: 1, Channel: 'CloudflareR2', ChannelName: 'images', FileSizeBytes: 1048576 };
        for (const name of ['remove', 'source', 'edit']) await db.put(name, '', { metadata });
        const stale = await db.list();
        const edited = { ...metadata, Tags: ['edited'] };
        const added = { ...metadata, TimeStamp: 2, FileSizeBytes: 2097152 };
        await db.put('manage@index@meta', JSON.stringify({ chunkCount: 1, totalCount: 3 }));
        await db.put('manage@index_0', JSON.stringify(stale.keys.map(({ name, metadata }) => ({ id: name, metadata }))));
        await db.delete('remove');
        await db.delete('source');
        await db.put('dest', '', { metadata });
        await db.put('edit', '', { metadata: edited });
        await db.put('new', '', { metadata: added });
        await store.index.record('remove', { fileId: 'remove' });
        await store.index.record('move', { originalFileId: 'source', newFileId: 'dest', metadata });
        await store.index.record('add', { fileId: 'edit', metadata: edited });
        await store.index.record('add', { fileId: 'new', metadata: added });
        assert.equal((await store.index.merge()).processedOperations, 4);
        const list = db.list;
        db.list = options => options.prefix ? list(options) : stale;
        const manifest = await db.get('manage@index@meta');
        const usage = await store.getFileMeta({ refresh: true });
        assert.equal(usage.channelStats['CloudflareR2:images'].usedMB, 4);
        assert.equal(await db.get('manage@index@meta'), manifest);
        await store.index.stagePage('stale', 0, null);
        assert.equal((await store.index.finalize('stale', 1, 3)).success, true);
        db.list = list;
        const { files } = await store.queryFiles({ count: -1 });
        assert.deepEqual(files.map(file => file.id).sort(), ['dest', 'edit', 'new']);
        assert.deepEqual(files.find(file => file.id === 'edit').metadata.Tags, ['edited']);
    });

    it('ignores deleted operation keys still visible in KV.list without rescanning file records', async () => {
        const db = memoryDatabase();
        const ctx = createContext('https://test', { env: { img_url: db } });
        const key = 'manage@index@meta';
        const old = 'manage@index@operation_1_old';
        await db.put(key, JSON.stringify({
            totalCount: 0, chunkCount: 0, keys: [], version: 'original', lastUpdated: 1, applied: { '1_old': 1 },
        }));
        await db.put(old, '{}');
        await getDatabase(ctx.env).index.record('add', { fileId: 'new.png', metadata: { TimeStamp: 2, Channel: 'CloudflareR2' } });
        const list = db.list;
        const stale = await list({ prefix: 'manage@index@operation_' });
        assert.equal((await getIndexInfo(ctx)).totalFiles, 1);
        assert.equal(await db.get(old), null);

        let scans = 0;
        db.list = options => {
            if (options.prefix === 'manage@index@operation_') return stale;
            if (!options.prefix) scans++;
            return list(options);
        };
        const stats = await getIndexInfo(ctx);
        assert.equal(stats.channelStats?.CloudflareR2, 1);
        assert.equal((await readIndex(ctx, { count: 60, fast: 'true' })).isIndexedResponse, true);
        assert.equal(scans, 0);

        // Idle maintenance drops the final marker even without another upload.
        db.list = list;
        const meta = JSON.parse(await db.get(key));
        assert.ok(meta.retired[old]);
        meta.retired[old] = 1;
        meta.lastUpdated = 1;
        await db.put(key, JSON.stringify(meta));
        await getDatabase(ctx.env).index.maintain({ scheduled: true });
        assert.equal(JSON.parse(await db.get(key)).retired[old], undefined);
        await getDatabase(ctx.env).index.record('remove', { fileId: 'new.png' });
        assert.equal((await getIndexInfo(ctx)).totalFiles, 0);
        assert.equal(JSON.parse(await db.get(key)).retired[old], undefined);
    });

    it('keeps byte precision when rebuilding channel usage from small files and legacy records', async () => {
        const db = memoryDatabase();
        const env = { img_url: db };
        const metadata = { TimeStamp: 1, Channel: 'S3', ChannelName: 'photos' };
        await db.put('legacy', '', { metadata: { ...metadata, FileSize: '1.25' } });
        for (let i = 0; i < 100; i++) {
            await db.put(String(i), '', { metadata: { ...metadata, FileSize: '0.00', FileSizeBytes: 4096 } });
        }
        const store = getDatabase(env);
        await store.getFileMeta({ refresh: true });
        assert.equal(await db.get('manage@index@meta'), null);
        assert.equal((await store.getFileMeta()).channelStats['S3:photos'].usedMB, 1.25 + 100 / 256);
        const { sessionId } = await call(config, env);
        await call(chunk, env, { sessionId, chunkId: 0, cursor: null });
        await call(finalize, env, { sessionId, totalChunks: 1, totalFiles: 101 });
        const meta = JSON.parse(await db.get('manage@index@meta'));
        assert.equal(meta.channelStats['S3:photos'].usedMB, 1.25 + 100 / 256);
    });

    it('retries a failed publication without changing the old snapshot or losing a delayed update', async () => {
        const db = memoryDatabase();
        const ctx = createContext('https://test', { env: { img_url: db } });
        const key = 'manage@index@meta';
        const original = JSON.stringify([{ id: 'a', metadata: { TimeStamp: 2, TgBotToken: 'hidden' } }]);
        await db.put(key, JSON.stringify({ totalCount: 1, chunkCount: 1, lastOperationId: '50_old' }));
        await db.put('manage@index_0', original);
        assert.equal((await getIndexInfo(ctx)).oldestFile.metadata.TgBotToken, undefined);

        const metadata = { TimeStamp: 4 };
        await db.put('b', '', { metadata });
        await db.put('manage@index@operation_10_old', JSON.stringify({
            type: 'add', timestamp: 10, data: { fileId: 'b', metadata: { TimeStamp: 1 } },
        }));
        const put = db.put;
        db.put = (...args) => {
            if (args[0] === key) throw new Error('rate limited');
            return put(...args);
        };
        const result = await getDatabase(ctx.env).index.merge();
        assert.equal(result.deferred, true);
        assert.deepEqual(result.index.files.map(file => file.id), ['b', 'a']);
        assert.equal(await db.get('manage@index_0'), original);
        assert.ok(await db.get('manage@index@operation_10_old'));
        const orphan = (await db.list({ prefix: 'manage@index_' })).keys.find(item => item.name !== 'manage@index_0');
        db.put = put;
        assert.equal((await getDatabase(ctx.env).index.merge()).processedOperations, 1);
        assert.equal((await getDatabase(ctx.env).index.merge()).processedOperations, 0);
        assert.equal((await readIndex(ctx)).files[0].metadata.TimeStamp, 4);
        const meta = JSON.parse(await db.get(key));
        meta.lastUpdated = 1;
        await db.put(key, JSON.stringify(meta));
        const abandoned = 'manage@index_1_abc_0';
        await db.put(abandoned, '[]');
        await getDatabase(ctx.env).index.maintain({ scheduled: true });
        assert.equal(await db.get(abandoned), null);
        assert.ok(await db.get(orphan.name));
        assert.ok(await db.get(meta.keys[0]));
    });

    it('keeps changes made after a rebuild page was scanned, including moves to an existing destination', async () => {
        const db = memoryDatabase();
        const env = { img_url: db };
        const ctx = createContext('https://test', { env });
        for (const id of ['a', 'b', 'c']) await db.put(id, '', { metadata: { TimeStamp: 1 } });
        const { sessionId } = await call(config, env);
        await call(chunk, env, { sessionId, chunkId: 0, cursor: null });
        await db.delete('a');
        await db.delete('b');
        await db.put('c', '', { metadata: { TimeStamp: 3 } });
        await db.put('d', '', { metadata: { TimeStamp: 2 } });
        const { index } = getDatabase(env);
        await index.record('remove', { fileId: 'a' });
        await index.record('batch_move', { operations: [{ originalFileId: 'b', newFileId: 'c', metadata: { TimeStamp: 3 } }] });
        await index.record('add', { fileId: 'd', metadata: { TimeStamp: 2 } });
        const published = await call(finalize, env, { sessionId, totalChunks: 1, totalFiles: 3 });
        assert.equal(published.indexedCount, 2);
        assert.equal(JSON.parse(await db.get('manage@index@meta')).totalCount, 2);
        assert.equal((await getDatabase(ctx.env).index.merge()).processedOperations, 0);
        assert.deepEqual((await readIndex(ctx)).files.map(file => file.id), ['c', 'd']);
    });

    it('keeps equal-time uploads on the same page after editing tags', async () => {
        const db = memoryDatabase();
        const ctx = createContext('https://test', { env: { img_url: db } });
        const files = ['a', 'b', 'c'].map(id => ({ id, metadata: { TimeStamp: 1 } }));
        await db.put('manage@index@meta', JSON.stringify({ totalCount: 3, chunkCount: 1 }));
        await db.put('manage@index_0', JSON.stringify(files));
        await getDatabase(ctx.env).index.record('add', { fileId: 'a', metadata: { TimeStamp: 1, Tags: ['edited'] } });
        const page = await readIndex(ctx, { count: 2 });
        assert.deepEqual(page.files.map(file => file.id), ['a', 'b']);
        assert.deepEqual(page.files[0].metadata.Tags, ['edited']);
        assert.equal((await readIndex(ctx, { start: 2 })).files[0].id, 'c');
    });

    it('reuses unchanged legacy chunks and paginates directories across chunk boundaries', async () => {
        const db = memoryDatabase();
        const ctx = createContext('https://test', { env: { img_url: db } });
        const key = 'manage@index@meta';
        await db.put(key, JSON.stringify({ totalCount: 4, chunkCount: 2 }));
        const file = (id, TimeStamp) => ({ id, metadata: { TimeStamp } });
        await db.put('manage@index_0', JSON.stringify([file('a/1', 4), file('a/sub/2', 3)]));
        await db.put('manage@index_1', JSON.stringify([file('a/3', 2), file('b/4', 1)]));
        await getDatabase(ctx.env).index.record('add', { fileId: 'a/1', metadata: { TimeStamp: 5 } });
        await getDatabase(ctx.env).index.merge();
        assert.equal(JSON.parse(await db.get(key)).keys[1], 'manage@index_1');
        const page = await readIndex(ctx, { directory: 'a', count: 2 });
        assert.equal(page.totalCount, 3);
        assert.equal(page.directFileCount, 2);
        assert.deepEqual(page.directories, ['a/sub']);
        assert.deepEqual(page.files.map(file => file.id), ['a/1', 'a/3']);
        const next = await readIndex(ctx, { directory: 'a', start: 1, count: 1 });
        assert.deepEqual(next.files.map(file => file.id), ['a/3']);

        const get = db.get;
        const reads = [];
        db.get = name => {
            if (name.startsWith('manage@index_')) reads.push(name);
            return get(name);
        };
        const tree = await getDirectoryTree(ctx);
        assert.equal(tree.children[0].children[0].path, 'a/sub/');
        assert.deepEqual(reads, []);
        const filtered = await readIndex(ctx, { directory: 'b', search: '4' });
        assert.equal(filtered.totalCount, 1);
        assert.deepEqual(reads, ['manage@index_1']);

        const meta = JSON.parse(await db.get(key));
        meta.directories[1] = [];
        await db.put(key, JSON.stringify(meta));
        assert.deepEqual((await readIndex(ctx, { directory: 'b' })).files, filtered.files);
    });
});

describe('manual KV index rebuild', () => {
    it('publishes only a complete scan, including empty pages, without transferring file metadata to the client', async () => {
        const db = memoryDatabase();
        const env = { img_url: db };
        const pages = [
            [{ name: 'chunk_photo.jpg', metadata: { TimeStamp: 1, TgBotToken: 'secret', Description: 'one\n"two"' } }],
            [{ name: 'manage@settings', metadata: { TimeStamp: 3 } }, { name: 'chunk_temp' }],
            [{ name: 'last.png', metadata: { TimeStamp: 2 } }],
        ];
        const list = db.list;
        db.list = async ({ cursor }) => {
            const position = Number(cursor || 0);
            const more = position < pages.length - 1;
            return { keys: pages[position], list_complete: !more, cursor: more ? String(position + 1) : null };
        };

        const { sessionId } = await call(config, env);
        const end = { sessionId, totalChunks: 3, totalFiles: 2 };
        let cursor = null;
        for (const [chunkId, storedCount] of [1, 0, 1].entries()) {
            const result = await call(chunk, env, { sessionId, chunkId, cursor });
            assert.equal(result.storedCount, storedCount);
            assert.equal(result.files, undefined);
            cursor = result.nextCursor;
            if (chunkId === 0) {
                assert.equal((await call(finalize, env, { ...end, totalChunks: 1, totalFiles: 1 })).success, false);
                assert.equal((await call(finalize, env, end)).success, false);
            }
        }
        db.list = list;
        assert.equal((await call(finalize, env, { ...end, totalFiles: 1 })).success, false);
        assert.equal(await db.get('manage@index@meta'), null);

        const result = await call(finalize, env, end);
        assert.equal(result.indexedCount, 2, result.error);
        const index = await readIndex(createContext('https://test', { env }), { count: -1 });
        assert.deepEqual(index.files.map(file => file.id), ['last.png', 'chunk_photo.jpg']);
        assert.equal(index.files[1].metadata.TgBotToken, undefined);
        assert.equal(index.files[1].metadata.Description, 'one\n"two"');
    });

    it('requires an actual empty scan and refuses to overwrite a newer index', async () => {
        const db = memoryDatabase();
        const env = { img_url: db };
        const { sessionId } = await call(config, env);
        const end = { sessionId, totalChunks: 1, totalFiles: 0 };
        assert.equal((await call(finalize, env, { ...end, totalChunks: 0 })).success, false);
        await call(chunk, env, { sessionId, chunkId: 0, cursor: null });
        const next = await call(config, env);
        await call(chunk, env, { sessionId: next.sessionId, chunkId: 0, cursor: null });
        assert.equal((await call(finalize, env, end)).indexedCount, 0);
        const metadata = await db.get('manage@index@meta');
        assert.equal((await call(finalize, env, { ...end, sessionId: next.sessionId })).code, 'INDEX_CHANGED');
        assert.equal(await db.get('manage@index@meta'), metadata);
    });

    it('never starts a rebuild on D1 or Docker SQLite', async () => {
        const env = { img_d1: { prepare() { assert.fail('Native databases need no index rebuild'); } } };
        for (const route of [config, chunk, finalize]) {
            assert.equal((await call(route, env, route === config ? undefined : {})).code, 'UNSUPPORTED');
        }
    });
});
