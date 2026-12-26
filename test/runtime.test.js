import assert from 'node:assert/strict';
import { onRequest } from '../functions/_middleware.js';
import { withProjectHeaders } from '../functions/utils/projectHeaders.js';
import { checkDatabaseConfig } from '../functions/utils/databaseAdapter.js';
import { readFile } from 'node:fs/promises';
import { loadFunction } from './helpers/loadFunction.js';

describe('deployment runtime', () => {
    for (const [runtime, database] of [
        ['pages', 'kv'], ['pages', 'd1'], ['worker', 'kv'], ['worker', 'd1'], ['node', 'sqlite'],
    ]) {
        it(`exposes the ${runtime} runtime and ${database} rebuild capability independently`, async () => {
            const userConfig = await loadFunction('functions/api/userConfig.js', {
                checkDatabaseConfig,
                fetchPageConfig: async () => ({ config: [{ id: 'serverRuntime', value: 'incorrect' }] }),
                fetchUploadConfig: async () => ({}),
            });
            const context = {
                env: database === 'kv' ? { img_url: { get() {} } } : { img_d1: { prepare() {} } },
                data: runtime === 'pages' ? {} : { serverRuntime: runtime },
                next: () => userConfig.onRequest(context),
            };
            const response = await onRequest(context);
            assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
            assert.equal(response.headers.get('X-Powered-By'), 'SanyueQi');
            assert.equal(context.env.SERVER_RUNTIME, runtime);
            const body = await response.json();
            assert.equal(body.serverRuntime, runtime);
            assert.equal(body.supportsIndexRebuild, database === 'kv');
            assert.equal(body.autoTagOnUpload, undefined);
        });
    }
});

describe('project response headers', () => {
    function assertProjectHeaders(response) {
        assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
        assert.equal(response.headers.get('X-Powered-By'), 'SanyueQi');
    }

    it('preserves streaming bodies, range/cache/CORS headers and multiple cookies', async () => {
        const headers = new Headers({
            'Content-Type': 'application/octet-stream',
            'Content-Length': '3',
            'Content-Range': 'bytes 0-2/10',
            'Cache-Control': 'private, max-age=86400',
            'ETag': '"file-etag"',
            'Access-Control-Allow-Origin': '*',
            'Vary': 'Range',
            'X-Project': 'upstream',
            'X-Powered-By': 'upstream',
        });
        headers.append('Set-Cookie', 'first=1; HttpOnly; Path=/');
        headers.append('Set-Cookie', 'second=2; Secure; Path=/');
        const original = new Response(new Uint8Array([0, 1, 255]), {
            status: 206, statusText: 'Partial Content', headers,
        });
        const response = withProjectHeaders(original);
        assertProjectHeaders(response);
        assert.equal(response.status, 206);
        assert.equal(response.statusText, 'Partial Content');
        assert.equal(response.body, original.body, 'reuse the stream instead of buffering or teeing it');
        assert.equal(original.bodyUsed, false);
        assert.equal(original.headers.get('X-Project'), 'upstream');
        assert.equal(original.headers.get('X-Powered-By'), 'upstream');
        for (const [name, value] of original.headers) {
            if (!['x-project', 'x-powered-by', 'set-cookie'].includes(name)) {
                assert.equal(response.headers.get(name), value, name);
            }
        }
        assert.deepEqual(response.headers.getSetCookie(), original.headers.getSetCookie());
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([0, 1, 255]));
    });

    it('handles immutable redirect headers without changing Location or status', () => {
        const original = Response.redirect('https://example.com/login', 302);
        assert.throws(() => original.headers.set('X-Test', 'value'), TypeError);
        const response = withProjectHeaders(original);
        assertProjectHeaders(response);
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('Location'), 'https://example.com/login');
        assert.equal(response.body, null);
    });

    it('publishes the same headers for Pages/Workers static assets', async () => {
        const rules = await readFile(new URL('../frontend-dist/_headers', import.meta.url), 'utf8');
        const globalRule = rules.split(/\r?\n(?=\S)/).find(block => block.startsWith('/*\n') || block.startsWith('/*\r\n'));
        assert.ok(globalRule, 'global asset header rule is present');
        assert.match(globalRule, /^\s+X-Project:\s*CloudFlare-ImgBed\s*$/mi);
        assert.match(globalRule, /^\s+X-Powered-By:\s*SanyueQi\s*$/mi);
    });
});
