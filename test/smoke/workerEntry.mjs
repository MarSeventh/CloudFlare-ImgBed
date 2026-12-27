import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { memoryDatabase } from '../helpers/loadFunction.js';
import { getDatabase } from '../../functions/utils/databaseAdapter.js';
import { addFileToIndex } from '../../functions/utils/indexManager.js';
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
globalThis.caches = { default: {
    async match(request) { return entries.get(request.url)?.clone(); },
    async put(request, response) { entries.set(request.url, response); },
    async delete(request) { return entries.delete(request.url); },
} };

const sqlite = new SqliteD1(':memory:');
sqlite.exec(await readFile(new URL('../../database/init.sql', import.meta.url), 'utf8'));
const objects = new Map();
const env = {
    img_d1: sqlite,
    img_r2: {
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

async function call(path, method = 'GET', headers = {}) {
    const tasks = [];
    const response = await worker.fetch(new Request(`https://img.test${path}`, { method, headers }), env, {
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
env.BASIC_USER = 'test-admin';
env.BASIC_PASS = 'test-password';
assert.equal((await call('/api/manage/list')).status, 401);
delete env.BASIC_USER;
delete env.BASIC_PASS;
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

// Permanent file: cached publicly, then given an expiry, then due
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
assert.equal(limited.headers.get('Cache-Control'), 'private, max-age=3600');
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
await kv.put('photo.jpg', '', { metadata: { TimeStamp: 2 } });
await addFileToIndex({ env: kvEnv }, 'photo.jpg', { TimeStamp: 2 });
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
