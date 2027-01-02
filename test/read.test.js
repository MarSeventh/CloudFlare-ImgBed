import { getDatabase } from '../functions/utils/databaseAdapter.js';
import assert from 'node:assert/strict';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createS3Client, isHuggingFaceS3, normalizeS3UserAgent, readS3Object } from '../functions/utils/storage/s3Client.js';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';
import { sqliteDatabase } from './helpers/database.js';
import { readIndex } from '../functions/utils/indexManager.js';
import { filterTagsByPrefix } from '../functions/utils/tagHelpers.js';
import * as fileTools from '../functions/file/fileTools.js';
import * as imageTransform from '../functions/file/imageTransform.js';
import * as adaptive from '../functions/random/adaptive.js';
import * as fileExpiryHelpers from '../functions/utils/fileExpiryHelpers.js';

describe('read and list files', () => {
    let db, mocks;

    beforeEach(() => {
        db = memoryDatabase();
        mocks = { getDatabase: () => getDatabase({ img_url: db }), ...fileExpiryHelpers };
    });

    function context(url) { return createContext(url); }

    it('preserves strict list filtering, OR selection, and generic historical metadata', async () => {
        const index = await loadFunction('functions/utils/indexManager.js', mocks);
        const files = [
            { id: 'a.png', metadata: { FileType: 'image/png' } },
            { id: 'b.mp4', metadata: { FileType: 'video/mp4' } },
            { id: 'c.bin', metadata: { FileType: 'application/x-image' } },
            { id: 'old.png', metadata: { FileType: 'application/octet-stream' } },
        ];
        await db.put('manage@index@meta', JSON.stringify({ chunkCount: 1, totalCount: files.length }));
        await db.put('manage@index_0', JSON.stringify(files));
        const ctx = context('https://test/api/manage/list');
        const images = await index.readIndex(ctx, { count: -1, fileType: ['image'] });
        assert.equal(images.success, true);
        assert.deepEqual(images.files.map(file => file.id), ['a.png']);
        const mixed = await index.readIndex(ctx, { count: -1, fileType: ['image', 'video'] });
        assert.deepEqual(mixed.files.map(file => file.id), ['a.png', 'b.mp4']);
        const other = await index.readIndex(ctx, { count: -1, fileType: ['other'] });
        assert.deepEqual(other.files.map(file => file.id), ['c.bin', 'old.png']);
        assert.equal((await index.readIndex(ctx, { count: -1, fileType: ['bogus'] })).files.length, 0);
    });

    it('stops reading filtered KV chunks once an append-only page is complete', async () => {
        const directories = Array.from({ length: 4 }, () => [['', 1]]);
        await db.put('manage@index@meta', JSON.stringify({ chunkCount: 4, totalCount: 4, directories }));
        for (let i = 0; i < 4; i++) {
            await db.put('manage@index_' + i, JSON.stringify([{ id: i + '.jpg', metadata: { TimeStamp: 4 - i } }]));
        }
        const reads = [];
        const get = db.get;
        db.get = key => {
            if (key.startsWith('manage@index_')) reads.push(key);
            return get(key);
        };
        const store = getDatabase({ img_url: db });
        const page = await store.queryFiles({ start: 1, count: 1, search: '.jpg', filesOnly: true });
        assert.deepEqual(page.files.map(file => file.id), ['1.jpg']);
        assert.deepEqual(reads, ['manage@index_0', 'manage@index_1']);
        assert.equal(page.totalCount, undefined);
    });

    it('keeps directory pagination, recursion and totals consistent through the management API', async () => {
        const fixture = await managementFixture();
        await fixture.seed([
            ['album/a.png', 'album/'], ['album/b.png', 'album/'], ['album/sub/c.png', 'album/sub/'], ['albumish/d.png', 'albumish/'],
            ['A&B+#%/100%.png', 'A&B+#%/'],
        ].map(([id, Directory]) => ({ id, metadata: { Channel: 'CloudflareR2', Directory, FileName: id, FileType: 'image/png' } })));
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const list = async query => {
            const response = await route.onRequest(createContext(`https://test/api/manage/list?${query}`, { env: fixture.env }));
            assert.equal(response.status, 200);
            return response.json();
        };
        const page = await list('dir=album&start=1&count=1');
        assert.equal(page.isIndexedResponse, true);
        assert.deepEqual(page.files.map(file => file.name), ['album/b.png']);
        assert.deepEqual(page.directories, ['album/sub']);
        assert.equal(page.totalCount, 3);
        assert.equal(page.directFileCount, 2);
        assert.equal(page.returnedCount, 1);
        assert.equal(page.directoryCounts, undefined);
        const filtered = await list('dir=album&fileType=image&directoryCounts=true');
        assert.deepEqual(filtered.directoryCounts, { 'album/sub': 1 });
        const more = await list('dir=album&fileType=image&start=1&count=1&filesOnly=true');
        assert.deepEqual(more.files, page.files);
        assert.equal(more.totalCount, undefined);
        assert.equal(more.directories, undefined);
        assert.equal(more.returnedCount, 1);
        const recursive = await list('dir=album&count=-1&recursive=true');
        assert.deepEqual(recursive.files.map(file => file.name), ['album/a.png', 'album/b.png', 'album/sub/c.png']);
        assert.deepEqual(recursive.directories, ['album/sub']);
        const expanded = await list('dir=album&recursive=true&includeDirectories=false&count=2');
        assert.deepEqual(expanded.files, recursive.files.slice(0, 2));
        assert.deepEqual(expanded.directories, []);
        assert.equal(expanded.totalCount, 3);
        assert.equal(expanded.directFileCount, undefined);
        assert.equal((await list('dir=album&count=-1&sum=true')).sum, 3);
        assert.deepEqual((await list('dir=album&search=B.PNG')).files.map(file => file.name), ['album/b.png']);
        const special = await list(new URLSearchParams({ dir: 'A&B+#%/', search: '100%' }));
        assert.deepEqual(special.files.map(file => file.name), ['A&B+#%/100%.png']);
    });

    it('distinguishes a partial index snapshot from unavailable and empty statistics', async () => {
        const fixture = await managementFixture();
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const info = () => context('https://test/api/manage/list?action=info');
        await fixture.db.put('manage@index@meta', JSON.stringify({ chunkCount: 2, totalCount: 2, lastUpdated: 123 }));
        await fixture.db.put('manage@index_0', JSON.stringify([{ id: 'a.jpg', metadata: {} }]));
        const pending = info();
        const partial = await route.onRequest(pending);
        assert.equal(partial.status, 200);
        assert.deepEqual(await partial.json(), {
            success: true, databaseType: 'kv', partial: true, totalFiles: 2, lastUpdated: 123,
            database: { type: 'KV', version: null, status: 'ready', task: null, processed: 0, error: null, retryAt: null },
        });
        assert.equal(pending.backgroundTasks.length, 0);

        // The new manifest can be visible before all its chunks. File records still provide full statistics.
        await fixture.db.put('a.jpg', '', { metadata: { TimeStamp: 1, Channel: 'S3' } });
        await fixture.db.put('b.jpg', '', { metadata: { TimeStamp: 2, Channel: 'S3' } });
        const recovered = await (await route.onRequest(info())).json();
        assert.equal(recovered.channelStats.S3, 2);
        assert.equal(recovered.newestFile.id, 'b.jpg');
        assert.equal(recovered.lastUpdated, 123);
        assert.equal(await fixture.db.get('manage@index_1'), null);
        await fixture.db.delete('a.jpg');
        await fixture.db.delete('b.jpg');

        await fixture.db.put('manage@index_1', JSON.stringify([{ id: 'b.jpg', metadata: {} }]));
        const full = await (await route.onRequest(info())).json();
        assert.equal(full.totalFiles, 2);
        assert.equal(full.typeStats.None, 2);

        await fixture.db.put('manage@index@meta', 'invalid');
        const unavailable = await route.onRequest(info());
        assert.equal(unavailable.status, 503);
        assert.equal((await unavailable.json()).success, false);

        await fixture.seed([]);
        const empty = await route.onRequest(info());
        assert.equal(empty.status, 200);
        assert.equal((await empty.json()).totalFiles, 0);
    });

    it('returns current file statistics if a concurrent list publishes the index first', async () => {
        const fixture = await managementFixture();
        await fixture.seed([]);
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const ctx = context('https://test/api/manage/list?action=info');
        const metadata = { TimeStamp: 1, Channel: 'S3' };
        await fixture.db.put('new.jpg', '', { metadata });
        await fixture.mocks.getDatabase().index.record('add', { fileId: 'new.jpg', metadata });
        const put = fixture.db.put;
        fixture.db.put = async (key, ...args) => {
            if (key.startsWith('manage@index_')) {
                fixture.db.put = put;
                await fixture.mocks.readIndex(context('https://test/api/manage/list'));
            }
            await put(key, ...args);
        };
        const response = await route.onRequest(ctx);
        assert.equal(response.status, 200);
        const stats = await response.json();
        assert.equal(stats.totalFiles, 1);
        assert.equal(stats.channelStats.S3, 1);
    });

    it('counts all matching files while KV merges at most three batches in the background', async function () {
        this.timeout(6000);
        const fixture = await managementFixture();
        await fixture.seed([]);
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const ctx = context('https://test/api/manage/list?dir=album&fileType=image&count=-1&sum=true');
        for (let i = 0; i < 301; i++) {
            const directory = i === 0 ? 'albumish/' : 'album/nested/';
            const fileId = directory + i + (i === 1 ? '.txt' : '.png');
            const metadata = { TimeStamp: i + 1, Directory: directory, FileType: i === 1 ? 'text/plain' : 'image/png' };
            await fixture.db.put(fileId, 'record', { metadata });
            await fixture.mocks.getDatabase().index.record('add', { fileId, metadata });
        }

        const indexedCount = async () => JSON.parse(await fixture.db.get('manage@index@meta')).totalCount;
        const first = await route.onRequest(ctx);
        assert.equal(first.status, 200);
        assert.equal((await first.json()).sum, 299);
        assert.equal(ctx.backgroundTasks.length, 1);
        await Promise.all(ctx.backgroundTasks);
        assert.equal(await indexedCount(), 300);
        const next = await route.onRequest(ctx);
        assert.equal((await next.json()).sum, 299);
    });

    it('serves an opt-in snapshot without waiting on log reads, then returns the current page', async () => {
        const fixture = await managementFixture();
        await fixture.seed([{ id: 'old.png', metadata: { TimeStamp: 1 } }]);
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const url = 'https://test/api/manage/list?count=60&fast=';
        const ctx = context(url + 'true');
        for (let i = 0; i < 21; i++) {
            await fixture.mocks.getDatabase().index.record('add', { fileId: i + '.png', metadata: { TimeStamp: i + 2 } });
        }
        const get = fixture.db.get;
        const gate = Promise.withResolvers();
        fixture.db.get = async key => {
            if (key.startsWith('manage@index@operation_')) await gate.promise;
            return get(key);
        };
        const stale = await (await route.onRequest(ctx)).json();
        assert.equal(stale.indexSyncing, true);
        assert.equal(stale.totalCount, 1);
        assert.deepEqual(await (await route.onRequest(context(url + 'sync'))).json(), { indexSyncing: true });
        gate.resolve();
        await Promise.all(ctx.backgroundTasks);
        const fresh = await (await route.onRequest(context(url + 'sync'))).json();
        assert.equal(fresh.indexSyncing, undefined);
        assert.equal(fresh.totalCount, 22);
        assert.equal(fresh.files[0].name, '20.png');
    });

    it('falls back to file records when pending operations cannot be listed and reports a failed fallback', async () => {
        const fixture = await managementFixture();
        await fixture.seed([]);
        await fixture.db.put('album/a.png', 'record', { metadata: { TimeStamp: 1 } });
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        const ctx = context('https://test/api/manage/list?dir=album&count=-1&sum=true');
        const list = fixture.db.list;
        fixture.db.list = options => {
            if (options.prefix.startsWith('manage@')) throw new Error('Index unavailable');
            return list(options);
        };
        assert.equal((await (await route.onRequest(ctx)).json()).sum, 1);
        fixture.db.list = async () => { throw new Error('Database unavailable'); };
        assert.equal((await route.onRequest(ctx)).status, 503);
    });

    it('returns explicit errors for malformed IDs and missing records without reading storage', async () => {
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        for (const [path, status] of [['%', 400], ['missing.png', 404]]) {
            const ctx = createContext('https://test/file/missing.png', {
                params: { path }, env: { img_r2: { get: () => assert.fail('should not read storage') } },
            });
            assert.equal((await route.onRequest(ctx)).status, status);
        }
    });

    it('keeps external files as redirects when no image transformation is requested', async () => {
        await db.put('external.png', '', { metadata: { Channel: 'External', ExternalLink: 'https://storage.invalid/photo.png' } });
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        const response = await route.onRequest(createContext('https://test/file/external.png', { params: { path: 'external.png' } }));
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('Location'), 'https://storage.invalid/photo.png');
    });

    it('requires admin authentication for previews and keeps authorized previews private', async () => {
        await db.put('blocked.png', '', { metadata: { Channel: 'CloudflareR2', FileType: 'image/png', ListType: 'Block' } });
        for (const authorized of [false, true]) {
            let reads = 0;
            const route = await loadFunction('functions/file/[[path]].js', {
                ...mocks, ...fileTools, ...imageTransform,
                fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
                AUTH_SCOPE: { ADMIN: 'admin' },
                authenticate: async options => {
                    assert.equal(options.authScope, 'admin');
                    assert.equal(options.requiredPermission, 'manage');
                    return { authorized, authType: authorized ? 'admin' : null };
                },
            });
            const ctx = createContext('https://test/file/blocked.png?from=admin', {
                params: { path: 'blocked.png' },
                env: { img_r2: { async get() {
                    reads++;
                    return { body: new Response('image').body, writeHttpMetadata() {} };
                } } },
            });
            const response = await route.onRequest(ctx);
            assert.equal(response.status, authorized ? 200 : 401);
            assert.equal(reads, authorized ? 1 : 0);
            assert.equal(response.headers.get('Cache-Control'), authorized ? fileTools.FILE_CACHE_CONTROL.PRIVATE : fileTools.FILE_CACHE_CONTROL.NO_STORE);
        }
    });

    async function listConsumers(readFiles, cache) {
        const dependencies = {
            ...adaptive, getDatabase, readIndex: readFiles, filterTagsByPrefix,
            fetchOthersConfig: async () => ({
                randomImageAPI: { enabled: true, allowedDir: 'album' },
                publicBrowse: { enabled: true, allowedDir: 'album' },
            }),
        };
        const globals = { caches: { default: cache } };
        return {
            random: await loadFunction('functions/random/index.js', dependencies, globals),
            browse: await loadFunction('functions/api/public/list.js', dependencies, globals),
            tags: await loadFunction('functions/api/manage/tags/autocomplete.js', dependencies),
        };
    }

    it('reports unavailable file lists without caching a false empty result', async () => {
        const routes = await listConsumers(async () => ({ success: false, files: [], directories: [] }), {
            match: async () => undefined,
            put: async () => assert.fail('A failed lookup must not populate the cache'),
        });
        for (const route of Object.values(routes)) {
            const response = await route.onRequest(createContext('https://test/?dir=album', {
                env: { img_d1: { prepare() { throw new Error('Database unavailable'); } } }
            }));
            assert.equal(response.status, 503);
            assert.equal(response.headers.get('Cache-Control'), 'no-store');
        }
    });

    it('applies public access rules, projections and filters to both legacy and indexed files', async () => {
        const { db, sqlite } = await sqliteDatabase();
        try {
            const metadata = { TimeStamp: 2, FileType: 'image/jpeg', UploadIP: 'private' };
            const insert = sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)');
            insert.run('album/été.jpg', JSON.stringify(metadata));
            insert.run('album/été-hidden.jpg', JSON.stringify({ ...metadata, ListType: 'Block' }));
            insert.run('album/adult.jpg', JSON.stringify({ ...metadata, Label: 'adult' }));
            insert.run('album/sub/old.jpg', JSON.stringify({ ...metadata, TimeStamp: 1 }));
            insert.run('album2/outside.jpg', JSON.stringify(metadata));
            await db.put('album/current.jpg', '', { metadata: { ...metadata, Directory: 'album/', TimeStamp: 3 } });
            await db.put('album/blocked.jpg', '', { metadata: { ...metadata, Directory: 'album/', ListType: 'Block' } });
            const { browse } = await listConsumers(readIndex, {});
            const list = async params => {
                const request = createContext('https://test/api/public/list?dir=album&' + params, { env: { img_d1: sqlite } });
                const response = await browse.onRequest(request);
                assert.equal(response.status, 200);
                const data = await response.json();
                assert.doesNotMatch(JSON.stringify(data), /private|outside|hidden|blocked|adult/);
                return data;
            };
            const page = await list('type=image');
            assert.equal(page.fileCount, 2);
            assert.deepEqual(page.files.map(file => file.name), ['album/current.jpg', 'album/été.jpg']);
            assert.deepEqual((await list('type=image&search=ÉTÉ')).files, [page.files[1]]);
            assert.deepEqual((await list('recursive=true&search=jpg&start=2&count=1')).files.map(file => file.name), ['album/sub/old.jpg']);
            assert.equal((await list('type=other')).fileCount, 0);
        } finally {
            sqlite.db.close();
        }
    });

    it('uses native file fields for public listings, random orientation and tag suggestions', async () => {
        const { db, sqlite } = await sqliteDatabase();
        try {
            const metadata = { FileType: 'image/png', FileSize: '1.20', TimeStamp: 1, Directory: 'album/', Width: 200, Height: 100 };
            await db.put('album/photo.png', '', { metadata: { ...metadata, Tags: ['Photo'], UploadIP: 'private' } });
            await db.put('album/hidden.png', '', { metadata: { ...metadata, ListType: 'Block' } });
            await db.put('album/sub/other.png', '', { metadata: { ...metadata, Width: 50, Directory: 'album/sub/' } });
            const { random, browse, tags } = await listConsumers(readIndex, {
                match: async () => undefined,
                put: async (url, response) => assert.doesNotMatch(await response.text(), /private|hidden/),
            });
            const request = path => createContext('https://test/' + path, { env: { img_d1: sqlite } });
            const listing = await (await browse.onRequest(request('api/public/list?dir=album'))).json();
            assert.deepEqual(listing.directories, ['album/sub']);
            assert.equal(listing.totalCount, 2);
            assert.equal(listing.fileCount, 1);
            assert.deepEqual(listing.files, [{
                name: 'album/photo.png', metadata: { FileType: 'image/png', FileSize: '1.20', TimeStamp: 1 },
            }]);
            const next = await browse.onRequest(request('api/public/list?dir=album&recursive=true&start=1&count=1'));
            assert.deepEqual((await next.json()).files.map(file => file.name), ['album/sub/other.png']);
            const percent = await browse.onRequest(request('api/public/list?dir=album&search=%25'));
            assert.equal(percent.status, 200);
            assert.deepEqual((await percent.json()).files, []);
            const image = await random.onRequest(request('random?dir=album&orientation=portrait'));
            assert.deepEqual(await image.json(), { url: '/file/album/sub/other.png' });
            await db.deleteFile('album/sub/other.png');
            const empty = await random.onRequest(request('random?dir=album&orientation=portrait'));
            assert.deepEqual(await empty.json(), {});
            const afterDelete = await browse.onRequest(request('api/public/list?dir=album'));
            assert.equal((await afterDelete.json()).totalCount, 1);
            const suggestions = await tags.onRequest(request('api/manage/tags/autocomplete?prefix=ph'));
            assert.deepEqual((await suggestions.json()).tags, ['photo']);
        } finally {
            sqlite.db.close();
        }
    });

    it('keeps content= working through the random API for records without a known type', async () => {
        const previousCaches = globalThis.caches;
        const route = await loadFunction('functions/random/index.js', {
            ...adaptive, ...mocks,
            fetchOthersConfig: async () => ({ randomImageAPI: { enabled: true, allowedDir: '' } }),
        });
        try {
            globalThis.caches = { default: { match: async () => new Response(JSON.stringify([{ name: 'notes.unknown', FileType: '' }])) } };
            const response = await route.onRequest({ request: new Request('https://test/random?content='), env: {} });
            assert.deepEqual(await response.json(), { url: '/file/notes.unknown' });
            const filtered = await route.onRequest({ request: new Request('https://test/random'), env: {} });
            assert.deepEqual(await filtered.json(), {});
        } finally {
            if (previousCaches === undefined) delete globalThis.caches;
            else globalThis.caches = previousCaches;
        }
    });

    it('streams Cloudflare S3 ranges through a short-lived object URL and preserves the upstream result', async () => {
        await db.put('photo.jpg', '', { metadata: { Channel: 'S3', FileType: 'image/jpeg' } });
        const channel = {
            endpoint: 'https://storage.invalid', region: 'us-west-001', pathStyle: true,
            bucketName: 'photos', key: 'folder/a b.jpg', accessKeyId: 'test', secretAccessKey: 'test',
            userAgent: 'gallery/1', cdnDomain: 'https://cdn.invalid',
        };
        let reads = 0;
        const requests = [];
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, createS3Client, normalizeS3UserAgent, isHuggingFaceS3,
            GetObjectCommand, getSignedUrl,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
            resolveS3Credentials: async () => { reads++; return channel; },
            buildCdnFileUrl: domain => domain,
        }, {
            fetch: async (url, init) => {
                if (url === channel.cdnDomain) return new Response(null, { status: 503 });
                requests.push(new Request(url, init));
                const range = init.headers.get('Range');
                if (range === 'bytes=0-0') return new Response('a', {
                    status: 206, headers: { 'Content-Length': '1', 'Content-Range': 'bytes 0-0/3' },
                });
                if (range === 'bytes=3-') return new Response('upstream error', {
                    status: 416, headers: { 'Content-Range': 'bytes */3' },
                });
                return new Response('abc', { headers: { 'Content-Length': '3' } });
            },
        });
        for (const [runtime, range, status, body, contentRange] of [
            ['pages', 'bytes=0-0', 206, 'a', 'bytes 0-0/3'],
            ['worker', 'bytes=1-', 200, 'abc', null],
            ['pages', 'bytes=3-', 416, '', 'bytes */3'],
        ]) {
            const response = await route.onRequest(createContext('https://test/file/photo.jpg', {
                env: { SERVER_RUNTIME: runtime }, headers: { Range: range }, params: { path: 'photo.jpg' },
            }));
            assert.equal(response.status, status);
            assert.equal(response.headers.get('Content-Range'), contentRange);
            assert.equal(await response.text(), body);
            const upstream = requests.at(-1);
            const url = new URL(upstream.url);
            assert.equal(url.pathname, '/photos/folder/a%20b.jpg');
            assert.equal(url.searchParams.get('X-Amz-Expires'), '60');
            assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
            assert.equal(upstream.redirect, 'manual');
            assert.equal(upstream.headers.get('Range'), range);
            assert.equal(upstream.headers.get('Accept-Encoding'), 'identity');
            assert.equal(upstream.headers.get('User-Agent'), channel.userAgent);
            channel.cdnDomain = '';
        }
        assert.equal(reads, 3);
        assert.equal(requests.length, 3);
    });

    it('follows HF bucket downloads without forwarding the S3 signature or losing the range', async () => {
        const channel = { endpoint: 'https://owner.s3.hf.co', accessKeyId: 'demo', secretAccessKey: 'secret' };
        const client = createS3Client(channel, { requestHandler: {
            async handle(request) {
                assert.equal(request.hostname, 'owner.s3.hf.co');
                assert.equal(request.path, '/bucket/test.mp4');
                assert.match(request.headers.authorization, /\/us-east-1\/s3\//);
                return { response: { statusCode: 302, headers: { location: 'https://cdn.invalid/file' }, body: new Blob().stream() } };
            },
        } });
        const originalFetch = globalThis.fetch;
        try {
            globalThis.fetch = async (url, { headers }) => {
                assert.equal(url, 'https://cdn.invalid/file');
                assert.equal(headers.has('Authorization'), false);
                assert.equal(headers.get('Range'), 'bytes=1-');
                return new Response('bc', { status: 206, headers: { 'Content-Range': 'bytes 1-2/3' } });
            };
            const command = new GetObjectCommand({ Bucket: 'bucket', Key: 'test.mp4', Range: 'bytes=1-' });
            const response = await readS3Object(client, channel, command);
            assert.equal(response.status, 206);
            assert.equal(response.headers.get('Content-Range'), 'bytes 1-2/3');
            assert.equal(await response.text(), 'bc');
        } finally {
            globalThis.fetch = originalFetch;
            client.destroy();
        }
    });

    it('keeps S3 HEAD and full downloads on the SDK and handles Node range responses', async () => {
        await db.put('photo.jpg', '', { metadata: { Channel: 'S3', FileType: 'image/jpeg' } });
        const commands = [];
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform, GetObjectCommand, HeadObjectCommand, readS3Object,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
            resolveS3Credentials: async () => ({ bucketName: 'photos', key: 'photo.jpg' }),
            buildCdnFileUrl: () => '',
            createS3Client: () => ({
                async send(command) {
                    commands.push(command);
                    if (command.input.Range === 'bytes=3-') {
                        throw Object.assign(new Error('InvalidRange'), {
                            $metadata: { httpStatusCode: 416 }, $response: { headers: { 'content-range': 'bytes */3' } },
                        });
                    }
                    return {
                        $metadata: { httpStatusCode: 200 }, ContentLength: 3,
                        Body: command instanceof HeadObjectCommand ? undefined : new Response('abc').body,
                    };
                },
            }),
        });
        for (const [runtime, method, range, status, body] of [
            ['pages', 'HEAD', 'bytes=0-0', 200, ''],
            ['worker', 'GET', null, 200, 'abc'],
            ['node', 'GET', 'bytes=1-', 200, 'abc'],
            ['node', 'GET', 'bytes=3-', 416, ''],
        ]) {
            const response = await route.onRequest(createContext('https://test/file/photo.jpg', {
                method, env: { SERVER_RUNTIME: runtime }, headers: range ? { Range: range } : {}, params: { path: 'photo.jpg' },
            }));
            assert.equal(response.status, status);
            assert.equal(await response.text(), body);
            if (status === 416) assert.equal(response.headers.get('Content-Range'), 'bytes */3');
            else assert.equal(response.headers.get('Content-Length'), '3');
        }
        assert.ok(commands[0] instanceof HeadObjectCommand);
        assert.deepEqual(commands.map(command => command.input.Range), [undefined, undefined, 'bytes=1-', 'bytes=3-']);
    });

    it('preserves GET/HEAD/Range response behavior and Content-Type parameters without historical inference', async () => {
        const route = await loadFunction('functions/file/[[path]].js', {
            ...mocks, ...fileTools, ...imageTransform,
            fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
        });
        for (const [type, expected] of [[' Application/PDF ; name=Photo ', 'application/pdf; name=Photo'], ['application/octet-stream', 'application/octet-stream']]) {
            await db.put('photo.jpg', '', { metadata: { Channel: 'CloudflareR2', FileName: 'photo.jpg', FileType: type } });
            for (const [method, range] of [['GET', false], ['HEAD', false], ['GET', true]]) {
                const ctx = context('https://test/file/photo.jpg');
                ctx.env.img_r2 = {};
                ctx.request = new Request(ctx.url, { method, headers: range ? { Range: 'bytes=0-1' } : {} });
                ctx.params = { path: 'photo.jpg' };
                ctx.env.img_r2.head = async () => ({ size: 6, writeHttpMetadata() {} });
                ctx.env.img_r2.get = async (id, options) => ({
                    body: new Response(range ? 'so' : 'source').body,
                    size: 6,
                    range: options?.range,
                    writeHttpMetadata(headers) { headers.set('Content-Type', 'application/octet-stream'); },
                });
                if (method === 'HEAD') ctx.env.img_r2.get = () => assert.fail('HEAD opened the file body');
                const response = await route.onRequest(ctx);
                if (method === 'HEAD') assert.equal(response.headers.get('Content-Length'), '6');
                assert.equal(response.status, range ? 206 : 200);
                assert.equal(response.headers.get('Content-Type'), expected);
                assert.equal(await response.text(), method === 'HEAD' ? '' : range ? 'so' : 'source');
                if (range) assert.equal(response.headers.get('Content-Range'), 'bytes 0-1/6');
            }
        }
    });

    for (const channel of ['TelegramNew', 'Discord']) {
        it(`clamps oversized and supports suffix byte ranges for ${channel} chunked files`, async () => {
            const content = new TextEncoder().encode('0123456789');
            const chunks = [
                { index: 0, fileId: 'first', messageId: 'first', size: 5 },
                { index: 1, fileId: 'last', messageId: 'last', size: 5 },
            ];
            const fetchChunk = id => new Response(id === 'first' ? content.slice(0, 5) : content.slice(5));
            const creds = { botToken: 'bot', channelId: 'channel', proxyUrl: '' };
            const route = await loadFunction('functions/file/[[path]].js', {
                ...mocks, ...fileTools, ...imageTransform,
                fetchSecurityConfig: async () => ({ access: { whiteListMode: false } }),
                resolveTelegramCredentials: async () => creds,
                resolveDiscordCredentials: async () => creds,
                TelegramAPI: class {
                    getFileContent(id) { return fetchChunk(id); }
                },
                DiscordAPI: class {
                    getFileContent(channelId, id) {
                        assert.equal(channelId, 'channel');
                        return fetchChunk(id);
                    }
                },
            });
            await db.put('chunks.bin', JSON.stringify(chunks), {
                metadata: { Channel: channel, IsChunked: true, TotalChunks: 2, FileName: 'chunks.bin', FileType: 'application/octet-stream' },
            });
            for (const [range, status, body, contentRange] of [
                ['bytes=0-99999999', 206, '0123456789', 'bytes 0-9/10'],
                ['bytes=5-999', 206, '56789', 'bytes 5-9/10'],
                ['bytes=5-', 206, '56789', 'bytes 5-9/10'],
                ['bytes=-3', 206, '789', 'bytes 7-9/10'],
                ['bytes=-500', 206, '0123456789', 'bytes 0-9/10'],
                ['bytes=10-', 416, 'Range Not Satisfiable', null],
                ['bytes=-0', 416, 'Range Not Satisfiable', null],
            ]) {
                const response = await route.onRequest(createContext('https://test/file/chunks.bin', {
                    headers: { Range: range }, params: { path: 'chunks.bin' },
                }));
                assert.equal(response.status, status, range);
                assert.equal(await response.text(), body, range);
                assert.equal(response.headers.get('Content-Range'), contentRange, range);
            }
        });
    }
});
