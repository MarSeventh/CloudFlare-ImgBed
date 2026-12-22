import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';
import { sqliteDatabase } from './helpers/database.js';

const origin = 'https://playground.example';
const credentials = `Basic ${btoa('dav-user:test-password')}`;

async function fixture() {
    const { sqlite, db } = await sqliteDatabase();
    const config = { webDAV: { enabled: true, username: 'dav-user', password: 'test-password', internalToken: 'internal-test-token' } };
    const renamed = [];
    const movedFolders = [];
    const deletions = { success: true, failed: [] };
    const files = new Map();
    const reads = [];
    const route = await loadFunction('functions/dav/[[path]].js', {
        fetchOthersConfig: async () => config,
        getDatabase: () => db,
    }, {
        fetch: async (url, init) => {
            if (new URL(url).pathname.startsWith('/file/')) {
                reads.push({ url, method: init.method });
                const body = files.get(decodeURIComponent(new URL(url).pathname.slice(6)));
                if (!body) return new Response('Not Found', { status: 404 });
                return new Response(init.method === 'HEAD' ? null : body, {
                    headers: { 'Content-Length': String(body.length), 'Content-Type': 'image/png', ETag: '"test-image"', 'Last-Modified': 'Mon, 01 Dec 2025 00:00:00 GMT' },
                });
            }
            if (new URL(url).pathname === '/api/manage/list') {
                return Response.json({ files: [], directories: [] });
            }
            if (new URL(url).pathname.startsWith('/api/manage/delete/')) return Response.json(deletions);
            if (new URL(url).pathname === '/api/manage/batch/move') {
                movedFolders.push(JSON.parse(init.body));
                if (movedFolders.length === 1) return Response.json({ success: false, failed: [], nextCursor: 'next' });
                return Response.json({ success: true, failed: [] });
            }
            assert.ok(new URL(url).pathname.startsWith('/api/manage/rename/'));
            assert.equal(init.headers.Authorization, 'Bearer internal-test-token');
            renamed.push({ url, body: JSON.parse(init.body) });
            return new Response('{}');
        },
    });
    const middleware = await loadFunction('functions/dav/_middleware.js', {
        checkDatabaseConfig: (context) => context.next(),
    });
    async function call(method, path = '/dav/', headers = {}, handler = route.onRequest) {
        const context = { request: new Request(`https://img.test${path}`, { method, headers: { Origin: origin, ...headers } }), env: {} };
        const run = (index) => index === middleware.onRequest.length
            ? handler(context)
            : middleware.onRequest[index]({ ...context, next: () => run(index + 1) });
        return run(0);
    }
    return { sqlite, db, config, renamed, movedFolders, files, reads, deletions, call };
}

describe('WebDAV browser access', () => {
    let dav;
    beforeEach(async () => { dav = await fixture(); });
    afterEach(() => dav.sqlite.db.close());

    it('answers unauthenticated preflight before configuration checks or protected handlers', async () => {
        const middleware = await loadFunction('functions/dav/_middleware.js', {
            checkDatabaseConfig: () => assert.fail('preflight checked the database'),
        });
        const request = new Request('https://img.test/dav/', {
            method: 'OPTIONS',
            headers: { Origin: origin, 'Access-Control-Request-Method': 'PROPFIND', 'Access-Control-Request-Headers': 'authorization,content-type,depth' },
        });
        const response = await middleware.onRequest[0]({ request, next: () => assert.fail('preflight ran a protected handler') });
        assert.equal(response.status, 204);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
        const allowed = response.headers.get('Access-Control-Allow-Headers').toLowerCase().split(', ');
        for (const header of ['authorization', 'content-type', 'depth', 'destination', 'overwrite', 'if-match']) {
            assert.ok(allowed.includes(header), header);
        }
        for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'MOVE', 'MKCOL']) {
            assert.ok(response.headers.get('Access-Control-Allow-Methods').split(', ').includes(method), method);
        }
        assert.equal(response.headers.get('DAV'), '1');
        assert.equal(response.body, null);
    });

    for (const method of ['PROPFIND', 'PUT']) {
        it(`keeps ${method} protected and exposes the authentication error to the browser`, async () => {
            const response = await dav.call(method);
            assert.equal(response.status, 401);
            assert.equal(response.headers.get('WWW-Authenticate'), 'Basic realm="WebDAV"');
            assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
            assert.ok(response.headers.get('Access-Control-Expose-Headers').includes('WWW-Authenticate'));
            assert.equal(await response.text(), method === 'HEAD' ? '' : 'Authorization required');
        });
    }

    it('retains invalid-credential and disabled-service rejection', async () => {
        const invalid = await dav.call('PROPFIND', '/dav/', { Authorization: `Basic ${btoa('dav-user:wrong')}` });
        assert.equal(invalid.status, 403);
        assert.equal(invalid.headers.get('Access-Control-Allow-Origin'), '*');
        dav.config.webDAV.enabled = false;
        const disabled = await dav.call('PROPFIND', '/dav/', { Authorization: credentials });
        assert.equal(disabled.status, 403);
        assert.equal(await disabled.text(), 'WebDAV is disabled');
    });

    it('returns an authenticated PROPFIND multistatus with CORS headers', async () => {
        const response = await dav.call('PROPFIND', '/dav/', { Authorization: credentials, Depth: '0' });
        assert.equal(response.status, 207);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
        assert.match(response.headers.get('Content-Type'), /application\/xml/);
        assert.match(await response.text(), /<D:href>\/dav\/<\/D:href>/);
    });

    it('checks an existing file with HEAD without requesting its download body', async () => {
        dav.files.set('blobs/ab/image', new Uint8Array([0, 1, 255]));
        const head = await dav.call('HEAD', '/dav/blobs/ab/image', { Authorization: credentials });
        assert.equal(head.status, 200);
        assert.equal(head.body, null);
        assert.equal(head.headers.get('Content-Length'), '3');
        assert.equal(head.headers.get('Access-Control-Allow-Origin'), '*');
        assert.deepEqual(dav.reads, [{ url: 'https://img.test/file/blobs/ab/image', method: 'HEAD' }]);
        const get = await dav.call('GET', '/dav/blobs/ab/image', { Authorization: credentials });
        for (const name of ['Content-Length', 'Content-Type', 'ETag', 'Last-Modified']) {
            assert.equal(head.headers.get(name), get.headers.get(name), name);
        }
        assert.deepEqual(new Uint8Array(await get.arrayBuffer()), new Uint8Array([0, 1, 255]));
    });

    it('keeps authentication optional when no credentials are configured', async () => {
        dav.config.webDAV.username = '';
        dav.config.webDAV.password = '';
        const response = await dav.call('MKCOL', '/dav/folder/');
        assert.equal(response.status, 201);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    });

    it('adds CORS without mutating immutable fetch response headers', async () => {
        const original = await fetch('data:application/octet-stream;base64,AAH/');
        assert.throws(() => original.headers.set('X-Test', 'value'), TypeError);
        const response = await dav.call('GET', '/dav/image.png', {}, () => original);
        assert.equal(response.body, original.body);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
        assert.equal(original.headers.get('Access-Control-Allow-Origin'), null);
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([0, 1, 255]));
    });


    it('includes CORS on returned and unhandled server errors', async () => {
        const returned = await dav.call('GET', '/dav/', {}, () => new Response('upstream failure', { status: 500 }));
        assert.equal(returned.status, 500);
        assert.equal(returned.headers.get('Access-Control-Allow-Origin'), '*');
        const original = console.error;
        console.error = () => {};
        try {
            const failed = await dav.call('GET', '/dav/', {}, () => { throw new Error('private error detail'); });
            assert.equal(failed.status, 500);
            assert.equal(failed.headers.get('Access-Control-Allow-Origin'), '*');
            assert.equal(await failed.text(), 'Internal server error');
        } finally {
            console.error = original;
        }
    });

    it('resolves long temporary paths for MOVE and preserves overwrite protection', async () => {
        const source = `blobs/ab/${'a'.repeat(64)}.tmp-${'b'.repeat(32)}`;
        const target = `blobs/ab/${'a'.repeat(64)}`;
        await dav.db.put(source, 'source', { metadata: { FileName: 'image.png' } });
        const headers = { Authorization: credentials, Destination: `https://img.test/dav/${target}`, Overwrite: 'F' };
        const response = await dav.call('MOVE', `/dav/${source}`, headers);
        assert.equal(response.status, 201);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
        assert.deepEqual(dav.renamed, [{ url: `https://img.test/api/manage/rename/${encodeURIComponent(source)}`, body: { newFileId: target } }]);
        await dav.db.put(target, 'existing destination');
        assert.equal((await dav.call('MOVE', `/dav/${source}`, headers)).status, 412);
        assert.equal(dav.renamed.length, 1);
        assert.equal(await dav.db.get(source), 'source');
        assert.equal(await dav.db.get(target), 'existing destination');
    });

    it('uses the full destination path on every page of a directory MOVE', async () => {
        await dav.db.put('source/sub/photo.png', 'source');
        const response = await dav.call('MOVE', '/dav/source/', {
            Authorization: credentials, Destination: 'https://img.test/dav/target/renamed/',
        });
        assert.equal(response.status, 201);
        const first = { folder: 'source', targetFolder: 'target/renamed', dist: '', paged: true };
        assert.deepEqual(dav.movedFolders, [first, { ...first, cursor: 'next' }]);
    });

    it('reports partially failed directory deletion and stops overwriting the directory', async () => {
        await dav.db.put('source/photo.png', 'source');
        await dav.db.put('target/existing.png', 'existing');
        dav.deletions.failed.push('existing.png');
        const failed = await dav.call('DELETE', '/dav/target/', { Authorization: credentials });
        assert.equal(failed.status, 500);
        assert.match(await failed.text(), /Some files could not be deleted/);
        const move = await dav.call('MOVE', '/dav/source/', { Authorization: credentials, Destination: 'https://img.test/dav/target/', Overwrite: 'T' });
        assert.equal(move.status, 500);
        assert.equal(dav.renamed.length, 0);
    });
});
