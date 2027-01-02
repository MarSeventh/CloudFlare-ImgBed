import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { memoryDatabase } from '../helpers/loadFunction.js';
import { getDatabase } from '../../functions/utils/databaseAdapter.js';
import { fileSaves } from '../../functions/utils/database/fileChanges.js';
import { SqliteD1 } from '../../deploy/server/sqliteD1.js';

// Drive the generated Worker entry with the production loader: real routes,
// middleware, Worker cache path and SQLite-backed D1. Only the Cache API and R2
// are doubles.
const worker = (await import('../../deploy/worker/index.js')).default;
const { routes } = await import('../../deploy/worker/routes.js');
for (const route of routes) {
    const handlers = Object.keys(route.module).filter(name => name.startsWith('onRequest'));
    assert.ok(handlers.length, route.path);
    for (const name of handlers) {
        const chain = [route.module[name]].flat();
        assert.ok(chain.length && chain.every(fn => typeof fn === 'function'), route.path);
    }
}

const HOUR = 60 * 60 * 1000;
const entries = new Map();
const purges = [];
const workerCache = {
    async purge(options) {
        purges.push(options);
        if (this.failNext) {
            this.failNext = false;
            return { success: false, errors: [{ message: 'Temporary failure' }] };
        }
        return { success: true };
    },
};
globalThis.caches = { default: {
    async match(request) { return entries.get(request.url)?.clone(); },
    async put(request, response) { entries.set(request.url, response); },
    async delete(request) { return entries.delete(request.url); },
} };

const sqlite = new SqliteD1(':memory:');
sqlite.exec(await readFile(new URL('../../database/init.sql', import.meta.url), 'utf8'));
sqlite.exec('DELETE FROM file_summary_state');
const objects = new Map();
const env = {
    // 只暴露 Worker 的 D1 接口，不继承本地服务的启动和调度策略。
    img_d1: { prepare: sqlite.prepare.bind(sqlite), applySchemaBatch: sqlite.applySchemaBatch.bind(sqlite) },
    img_r2: {
        async put(id, file) { objects.set(id, await file.arrayBuffer()); },
        async head(id) { return objects.has(id) ? { size: 1, writeHttpMetadata() {} } : null; },
        async get(id) { return objects.has(id) ? { body: new Response(objects.get(id)).body, size: 1, writeHttpMetadata() {} } : null; },
        async delete(id) { objects.delete(id); },
    },
};

async function setFile(id, metadata) {
    await sqlite.prepare('INSERT OR REPLACE INTO files (id, value, metadata) VALUES (?, ?, ?)')
        .bind(id, '', JSON.stringify({ Channel: 'CloudflareR2', FileType: 'image/png', ...metadata })).run();
    objects.set(id, 'x');
}

async function call(path, method = 'GET', headers = {}, body) {
    const tasks = [];
    const response = await worker.fetch(new Request(`https://img.test${path}`, { method, headers, body }), env, {
        cache: workerCache,
        waitUntil: promise => tasks.push(promise),
    });
    await Promise.all(tasks);
    assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
    assert.equal(response.headers.get('X-Powered-By'), 'SanyueQi');
    return response;
}

// Responses outside the route middleware must also carry the project headers.
assert.equal((await call('/missing')).status, 404);
assert.equal((await call('/api/auth/adminLogin')).status, 405);
// Old records remain readable and new uploads use the current format before the first admin visit.
await setFile('legacy.png', { TimeStamp: 1 });
assert.equal(await (await call('/file/legacy.png')).text(), 'x');
assert.equal((await call('/api/userConfig')).status, 200);
const upload = new FormData();
upload.set('file', new File(['z'], 'new.png', { type: 'image/png' }));
const uploaded = await call('/upload?uploadChannel=cfr2&uploadNameType=origin&autoRetry=false', 'POST', {}, upload);
assert.equal(uploaded.status, 200, await uploaded.text());
assert.equal(await (await call('/file/new.png')).text(), 'z');
assert.ok(await sqlite.prepare("SELECT timestamp FROM files WHERE id='new.png'").first('timestamp'));
env.BASIC_USER = 'test-admin';
env.BASIC_PASS = 'test-password';
assert.equal((await call('/api/manage/list')).status, 401);
const securityKey = 'manage@sysConfig@security';
await getDatabase(env).put(securityKey, JSON.stringify({
    apiTokens: { tokens: { test: { token: 'test-list', permissions: ['list'] } } },
}));
assert.equal((await call('/api/manage/list', 'GET', { Authorization: 'Bearer test-list' })).status, 200);
await getDatabase(env).delete(securityKey);
delete env.BASIC_USER;
delete env.BASIC_PASS;
const databaseStatus = '/api/manage/list?action=database-status';
const retry = '/api/manage/list?action=database-retry';
assert.equal((await call(databaseStatus, 'POST')).status, 405);
assert.equal((await call(retry)).status, 405);
assert.equal(await sqlite.prepare('SELECT id FROM database_migrations').first(), null);
assert.equal(await sqlite.prepare("SELECT timestamp FROM files WHERE id='legacy.png'").first('timestamp'), null);
const overview = await (await call('/api/manage/list?action=info')).json();
assert.equal(overview.totalFiles, 2);
assert.equal(overview.database.status, 'pending');
assert.equal(overview.database.version, '2.8.3-3');
assert.equal(await sqlite.prepare("SELECT timestamp FROM files WHERE id='legacy.png'").first('timestamp'), 1);
const checkpoint = JSON.parse(await sqlite.prepare("SELECT state FROM database_migrations WHERE id='fileQueries'").first('state'));
assert.equal(checkpoint.status, 'ready');
assert.equal(checkpoint.version, '2.8.3');
assert.equal(checkpoint.processed, 1);
entries.clear();
// The first three batches covered the old file, initial summaries and file status.
// Polling reports the remaining task before scheduling it in the background.
const remaining = await (await call(databaseStatus)).json();
assert.equal(remaining.database.task, 'uploadIPs');
assert.equal(remaining.database.status, 'pending');
assert.equal(remaining.database.version, overview.database.version);
const details = await (await call(databaseStatus)).json();
assert.equal(details.database.status, 'ready');
assert.equal(details.database.type, 'D1');
assert.equal(details.database.version, overview.database.version);
assert.deepEqual(await (await call(retry, 'POST')).json(), details);
env.ASSETS = { fetch: async () => new Response('body { color: red; }', {
    headers: { 'Content-Type': 'text/css', 'Cache-Control': 'public, max-age=3600' },
}) };
const asset = await call('/css/app.css');
assert.equal(asset.headers.get('Content-Type'), 'text/css');
assert.equal(asset.headers.get('Cache-Control'), 'public, max-age=3600');
assert.equal(await asset.text(), 'body { color: red; }');
// A verified pin injects CDN config into SPA index.html while leaving static assets and disabled/local requests untouched.
const build = { schemaVersion: 1, packageName: 'cloudflare-imgbed', version: '2.7.9',
    commit: 'a'.repeat(40), buildId: 'a'.repeat(20), packageVersion: '2.7.9-commit.g' + 'a'.repeat(20),
    dirty: false, frontendDistSha256: 'b'.repeat(64) };
const spaHtml = '<!doctype html><html><head><!--__SANYUE_ASSET_CDN_START__--><script defer src="/js/app.js"></script><!--__SANYUE_ASSET_CDN_END__--></head><body><div id="app"></div></body></html>';
let cdnEnabled = true;
let provider;
env.img_url = { get: async () => JSON.stringify({ assetCdnEnabled: cdnEnabled, assetCdnPin: { build }, assetCdnProvider: provider }) };
env.ASSETS = { fetch: async input => {
    const pathname = new URL(input.url ?? input).pathname;
    if (pathname === '/.sanyue-build.json') return Response.json(build);
    if (pathname === '/' || pathname === '/dashboard') {
        return new Response(spaHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"spa-v1"' } });
    }
    return new Response('local asset', { headers: { 'Content-Type': 'application/javascript' } });
} };
const spa = await call('/dashboard');
assert.equal(spa.status, 200);
assert.equal(spa.headers.get('Cache-Control'), 'no-store');
assert.equal(spa.headers.get('ETag'), null);
assert.ok((await spa.text()).includes(`window.__SANYUE_ASSET_CDN__={"base":"https://cdn.jsdelivr.net/npm/cloudflare-imgbed@${build.packageVersion}/frontend-dist","images":true};`));
const localBypass = await call('/?local=1');
assert.equal(localBypass.headers.get('ETag'), '"spa-v1"');
assert.equal(await localBypass.text(), spaHtml);
const staticJs = await call('/js/app.js?private=1');
assert.equal(staticJs.status, 200);
assert.equal(await staticJs.text(), 'local asset');
provider = 'zstatic';
const zstaticSpa = await call('/');
assert.ok((await zstaticSpa.text()).includes(`window.__SANYUE_ASSET_CDN__={"base":"https://s4.zstatic.net/npm/cloudflare-imgbed@${build.packageVersion}/frontend-dist","images":false};`));
cdnEnabled = false;
const disabledSpa = await call('/');
assert.equal(disabledSpa.headers.get('ETag'), '"spa-v1"');
assert.equal(await disabledSpa.text(), spaHtml);
delete env.img_url;
delete env.ASSETS;

// Workers Cache runs outside the isolate. Exercise the actual headers and purge calls on misses.
const photo = 'folder/测试.png';
await setFile(photo, {});
const original = await call('/file/' + photo);
const tag = original.headers.get('Cache-Tag');
assert.match(tag, /^file-[a-f0-9]{64}$/);
assert.equal(original.headers.get('Cache-Control'), 'public, max-age=2592000');
assert.equal((await call('/file/' + photo + '?v=2')).headers.get('Cache-Tag'), tag);
assert.equal(entries.size, 0, 'no second file cache in caches.default');
assert.match((await call('/api/userConfig')).headers.get('Cache-Control'), /no-store/);
assert.match((await call('/file/' + photo, 'GET', { Range: 'bytes=0-0' })).headers.get('Cache-Control'), /no-store/);
assert.equal((await call('/file/' + photo + '?from=admin')).headers.has('Cache-Tag'), false);

const jsonHeaders = { 'Content-Type': 'application/json' };
purges.length = 0;
const patch = await call('/api/manage/metadata/' + photo, 'PATCH', jsonHeaders, JSON.stringify({ ExpiresAt: Date.now() + HOUR }));
assert.equal(patch.status, 200, await patch.text());
assert.deepEqual(purges, [{ tags: [tag] }]);
const expiring = await call('/file/' + photo);
const ttl = Number(expiring.headers.get('Cache-Control').match(/^public, max-age=(\d+), must-revalidate$/)?.[1]);
assert.ok(ttl > 3500 && ttl <= 3600);
assert.equal(expiring.headers.get('Cache-Tag'), tag);
await setFile(photo, { ExpiresAt: Date.now() + 60 * 24 * HOUR });
assert.equal((await call('/file/' + photo)).headers.get('Cache-Control'), 'public, max-age=2592000, must-revalidate');
await setFile(photo, { ExpiresAt: Date.now() + 900 });
assert.match((await call('/file/' + photo)).headers.get('Cache-Control'), /no-store/);
await setFile(photo, { ExpiresAt: Date.now() - 1 });
assert.equal((await call('/file/' + photo)).status, 404);

await setFile(photo, {});
for (const action of ['block', 'white']) {
    purges.length = 0;
    workerCache.failNext = action === 'block';
    assert.equal((await call('/api/manage/' + action + '/' + photo)).status, 200);
    const expected = { tags: [tag] };
    assert.deepEqual(purges, action === 'block' ? [expected, expected] : [expected]);
}
purges.length = 0;
const security = await call('/api/manage/sysConfig/security', 'POST', jsonHeaders, JSON.stringify({
    access: { allowedDomains: 'allowed.test', whiteListMode: true },
}));
assert.equal(security.status, 200, await security.text());
assert.deepEqual(purges, [{ pathPrefixes: ['/file/'] }]);
const restricted = await call('/file/' + photo, 'GET', { Referer: 'https://allowed.test/' });
assert.equal(restricted.status, 200);
assert.equal(restricted.headers.has('Cache-Tag'), false);
assert.match(restricted.headers.get('Cache-Control'), /no-store/);
await setFile(photo, { ListType: 'White', ExpiresAt: Date.now() + HOUR });
const referer = 'https://allowed.test/';
const privateFile = await call('/file/' + photo, 'GET', { Referer: referer });
const privateCheck = await call('/file/' + photo, 'GET', {
    Referer: referer, 'If-None-Match': privateFile.headers.get('ETag'),
});
assert.equal(privateCheck.status, 304);
assert.equal(privateCheck.headers.has('Cache-Tag'), false);
assert.match(privateCheck.headers.get('Cache-Control'), /no-store/);
const originalFetch = globalThis.fetch;
try {
    globalThis.fetch = async () => new Response('blocked');
    const denied = await call('/file/' + photo, 'GET', { Referer: 'https://other.test/' });
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('Cache-Control'), /no-store/);
    assert.equal(denied.headers.has('Cache-Tag'), false);
} finally {
    globalThis.fetch = originalFetch;
}
await getDatabase(env).delete(securityKey);

// Disabling Workers Cache restores the original Cache API checks.
env.WORKERS_CACHE_ENABLED = 'false';
entries.clear();
await setFile('photo.png', {});
assert.equal((await call('/file/photo.png')).headers.get('Cache-Control'), 'public, max-age=2592000');
assert.equal(entries.size, 1);
// Model a response cached before project headers were introduced.
const cached = entries.get('https://img.test/file/photo.png');
cached.headers.delete('X-Project');
cached.headers.set('X-Powered-By', 'upstream');
assert.equal(await (await call('/file/photo.png')).text(), 'x');
const head = await call('/file/photo.png', 'HEAD');
assert.equal(head.status, 200);
assert.equal(head.body, null);
assert.equal(cached.headers.has('X-Project'), false, 'do not mutate the stored cache entry');

await setFile('photo.png', { ExpiresAt: Date.now() + 7 * 24 * HOUR });
const limited = await call('/file/photo.png');
assert.equal(limited.status, 200);
assert.match(limited.headers.get('Cache-Control'), /^public, max-age=604(799|800), must-revalidate$/);
assert.equal(entries.size, 0, 'stale public entry must be dropped');
const etag = limited.headers.get('ETag');
assert.equal((await call('/file/photo.png', 'GET', { 'If-None-Match': etag })).status, 304);

await setFile('photo.png', { ExpiresAt: Date.now() - 1 });
for (const method of ['GET', 'HEAD']) {
    assert.equal((await call('/file/photo.png', method)).status, 404, method);
}

// Scheduled cleanup removes files past the grace period
await setFile('old.png', { ExpiresAt: Date.now() - HOUR });
const tasks = [];
await worker.scheduled({}, env, { waitUntil: promise => tasks.push(promise) });
await Promise.all(tasks);
assert.equal(objects.has('old.png'), false);
assert.equal(await sqlite.prepare('SELECT id FROM files WHERE id = ?').bind('old.png').first(), null);

// A single trigger cleans expired objects and publishes the resulting KV index.
const kv = memoryDatabase();
const kvEnv = { img_url: kv, img_r2: env.img_r2 };
const store = getDatabase(kvEnv);
const old = { Channel: 'CloudflareR2', TimeStamp: 1, ExpiresAt: Date.now() - HOUR };
await store.put('expired.png', '', { metadata: old });
objects.set('expired.png', 'x');
await store.index.rebuild();
const saves = fileSaves(store);
await saves.save('photo.jpg', '', { TimeStamp: 2 });
await saves.flush();
const scheduled = () => {
    const pending = [];
    worker.scheduled({}, kvEnv, { waitUntil: promise => pending.push(promise) });
    return Promise.all(pending);
};
await scheduled();
assert.equal(objects.has('expired.png'), false);
const manifest = JSON.parse(await kv.get('manage@index@meta'));
assert.equal(manifest.totalCount, 1);
assert.equal(JSON.parse(await kv.get(manifest.keys[0]))[0].id, 'photo.jpg');
assert.equal(Object.keys(manifest.applied).length, 2);

console.log('Worker entry passed: response headers, cache check, ETag revalidation and scheduled cleanup');
