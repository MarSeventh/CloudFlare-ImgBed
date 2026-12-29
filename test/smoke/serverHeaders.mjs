import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { SqliteD1 } from '../../deploy/server/sqliteD1.js';
import { getDatabase } from '../../functions/utils/databaseAdapter.js';
import { LocalR2Storage } from '../../deploy/server/r2Storage.js';
import { powerShellForm } from '../helpers/powerShellForm.mjs';

// Run the real server in an isolated checkout so no user database or R2 files are touched.
const root = fileURLToPath(new URL('../..', import.meta.url));
const temporaryRoot = resolve(tmpdir());
const fixture = await mkdtemp(join(temporaryRoot, 'imgbed-header-test-'));
let server;
let closed;
let output = '';
try {
    for (const directory of ['deploy/server', 'deploy/common/runtime.js', 'functions', 'database']) {
        await cp(join(root, directory), join(fixture, directory), { recursive: true });
    }
    await writeFile(join(fixture, 'package.json'), '{"type":"module"}');
    await symlink(join(root, 'node_modules'), join(fixture, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    await mkdir(join(fixture, 'frontend-dist'));
    const spaHtml = [
        '<!doctype html><html><head><title>Header test</title>',
        '<!--__SANYUE_ASSET_CDN_START__-->',
        '<link rel="stylesheet" href="/css/app.css">',
        '<script defer src="/js/app.js"></script>',
        '<!--__SANYUE_ASSET_CDN_END__-->',
        '</head><body><div id="app"></div></body></html>',
    ].join('');
    const build = {
        schemaVersion: 1,
        packageName: 'cloudflare-imgbed',
        version: '2.7.9',
        commit: 'a'.repeat(40),
        buildId: 'a'.repeat(20),
        packageVersion: '2.7.9-commit.g' + 'a'.repeat(20),
        dirty: false,
        frontendDistSha256: 'b'.repeat(64),
    };
    await writeFile(join(fixture, 'frontend-dist/index.html'), spaHtml);
    await writeFile(join(fixture, 'frontend-dist/.sanyue-build.json'), JSON.stringify(build));
    await writeFile(join(fixture, 'frontend-dist/style.css'), 'body { color: red; }');
    // 两个回环地址都能访问测试服务。通过最终 URL 验证只有当前请求的同源调用走内部端口。
    await writeFile(join(fixture, 'functions/api/selfFetch.js'), `
        export async function onRequest({ env }) {
            const asset = new URL('http://127.0.0.1:' + env.PORT + '/style.css');
            const response = await fetch(asset, { method: 'HEAD' });
            return new Response(new URL(response.url).hostname);
        }
    `);

    await mkdir(join(fixture, 'data'));
    const sqlite = new SqliteD1(join(fixture, 'data/database.sqlite'));
    try {
        sqlite.exec(await readFile(join(fixture, 'database/init.sql'), 'utf8'));
        sqlite.exec(`CREATE INDEX idx_files_tags ON files(tags);
            INSERT INTO files(id, metadata) VALUES ('legacy/photo', '{"TimeStamp":1}')`);
        const db = getDatabase({ img_d1: sqlite });
        await db.put('manage@index_0', 'old snapshot');
        await db.put('manage@sysConfig@others', JSON.stringify({
            webDAV: { enabled: true, username: 'dav-user', password: 'test-password' },
            randomImageAPI: { enabled: true, allowedDir: 'blobs' },
        }));
        await db.put('blobs/ab/test-image', '', {
            metadata: {
                Channel: 'CloudflareR2', FileName: 'image.png', FileType: 'image/png',
                TimeStamp: 1, Directory: 'blobs/ab/',
            },
        });
        await new LocalR2Storage(join(fixture, 'data/r2')).put('blobs/ab/test-image', 'image-bytes');
    } finally {
        sqlite.db.close();
    }

    // 自引用请求使用 PORT，需在启动前确定临时端口。
    const reservation = createServer();
    await new Promise(resolveReady => reservation.listen(0, '127.0.0.1', resolveReady));
    const port = reservation.address().port;
    await new Promise(resolveClosed => reservation.close(resolveClosed));

    server = spawn(process.execPath, ['--import', './deploy/server/register.mjs', 'deploy/server/index.js'], {
        cwd: fixture,
        env: { ...process.env, PORT: String(port), MAINTENANCE_CRON: 'off' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    closed = new Promise(resolveExit => server.once('close', resolveExit));
    const origin = await new Promise((resolveReady, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Server startup timed out:\n${output}`)), 15000);
        const finish = (error, address) => {
            clearTimeout(timeout);
            if (error) reject(error);
            else resolveReady(address);
        };
        server.once('error', error => finish(error));
        server.once('exit', code => finish(new Error(`Server exited (${code}):\n${output}`)));
        server.stderr.on('data', chunk => { output += chunk; });
        server.stdout.on('data', chunk => {
            output += chunk;
            const match = output.match(/Server running at http:\/\/0\.0\.0\.0:(\d+)/);
            if (match) finish(null, `http://127.0.0.1:${match[1]}`);
        });
    });

    const upgraded = new SqliteD1(join(fixture, 'data/database.sqlite'));
    try {
        assert.equal(await upgraded.prepare("SELECT 1 FROM settings WHERE key='manage@index_0'").first(), null);
        assert.equal(await upgraded.prepare("SELECT directory FROM files WHERE id='legacy/photo'").first('directory'), 'legacy/');
        assert.equal(await upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_files_tags'").first(), null);
    } finally {
        upgraded.db.close();
    }

    const cases = [
        ['/', {}, 200],
        ['/index.html', {}, 200],
        ['/dashboard', {}, 200],
        ['/style.css', {}, 200],
        ['/style.css', { method: 'HEAD' }, 200],
        ['/api/userConfig', {}, 200],
        ['/api/manage/list?action=info', {}, 200],
        ['/api/manage/list?action=rebuild', {}, 200],
        ['/api/manage/batch/index/config', {}, 409],
        ['/api/auth/adminLogin', {}, 405],
        ['/api/auth/adminLogin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }, 500],
        ['/missing', { method: 'POST' }, 404],
    ];
    for (const [path, init, status] of cases) {
        const response = await fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(10000) });
        const body = await response.text();
        assert.equal(response.status, status, `${init.method || 'GET'} ${path}: ${body}`);
        assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed', path);
        assert.equal(response.headers.get('X-Powered-By'), 'SanyueQi', path);
        if (init.method === 'HEAD') assert.equal(body, '');
        if (path === '/' || path === '/index.html' || path === '/dashboard') {
            assert.equal(body, spaHtml, `${path} must return complete HTML when CDN is off`);
            assert.ok(body.includes('<div id="app"></div>'), `${path} missing #app`);
        }
        if (path === '/style.css' && !init.method) assert.equal(body, 'body { color: red; }');
        if (path === '/api/userConfig') {
            const config = JSON.parse(body);
            assert.equal(config.serverRuntime, 'node');
            assert.equal(config.supportsIndexRebuild, false);
        }
        if (path.endsWith('action=info')) {
            const info = JSON.parse(body);
            assert.equal(info.databaseType, 'd1');
            assert.equal(info.database.type, 'SQLite');
            assert.equal(info.database.status, 'ready');
        }
        if (path.endsWith('action=rebuild')) assert.match(body, /No action needed/);
        if (path.endsWith('/index/config')) assert.equal(JSON.parse(body).code, 'UNSUPPORTED');
    }

    const internalOrigin = `http://localhost:${port}`;
    async function checkSelfFetch(base, expectedHost) {
        const response = await fetch(base + '/api/selfFetch', { signal: AbortSignal.timeout(10000) });
        assert.equal(await response.text(), expectedHost);
    }
    await checkSelfFetch(internalOrigin, '127.0.0.1');
    await Promise.all([
        checkSelfFetch(origin, 'localhost'),
        checkSelfFetch(internalOrigin, '127.0.0.1'),
    ]);
    const random = await fetch(origin + '/random?type=img&dir=blobs', { signal: AbortSignal.timeout(10000) });
    assert.equal(random.status, 200);
    assert.equal(await random.text(), 'image-bytes');

    const payload = Buffer.from([0, 255, 128, 13, 10, 45, 45, 0, 1]);
    const browser = new FormData();
    browser.append('file', new Blob([payload]), 'image.png');
    // 反向代理已设置 X-Real-IP 时，服务端会保留 Hono 的只读请求方法（#826）。
    const proxied = { method: 'POST', headers: { 'X-Real-IP': '192.0.2.7' }, body: browser };
    for (const init of [powerShellForm(payload), proxied]) {
        const upload = await fetch(origin + '/upload?uploadChannel=cfr2&autoRetry=false', init);
        assert.equal(upload.status, 200);
        const [{ src }] = await upload.json();
        const download = await fetch(origin + src);
        assert.equal(download.status, 200);
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), payload);
    }

    // 开启 CDN 后验证 /、/index.html、/dashboard 均能收到完整 HTML（含 #app，无 Content-Length 截断），以及 ?local=1 绕过。
    const enableSqlite = new SqliteD1(join(fixture, 'data/database.sqlite'));
    try {
        const db = getDatabase({ img_d1: enableSqlite });
        await db.put('manage@sysConfig@page', JSON.stringify({
            assetCdnEnabled: true,
            assetCdnProvider: 'jsdelivr',
            assetCdnPin: { build },
        }));
    } finally {
        enableSqlite.db.close();
    }
    for (const path of ['/', '/index.html', '/dashboard']) {
        const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10000) });
        const body = await response.text();
        assert.equal(response.status, 200, path);
        assert.equal(response.headers.get('Cache-Control'), 'no-store', path);
        assert.ok(body.includes(`window.__SANYUE_ASSET_CDN__={"base":"https://cdn.jsdelivr.net/npm/cloudflare-imgbed@${build.packageVersion}/frontend-dist","images":true};`), path);
        assert.ok(body.includes('<div id="app"></div>'), `${path} truncated when CDN is on`);
        assert.ok(!body.includes('<script defer src="/js/app.js"></script>'), `${path} kept duplicate native script tag`);
    }
    const localBypass = await fetch(`${origin}/?local=1`, { signal: AbortSignal.timeout(10000) });
    assert.equal(await localBypass.text(), spaHtml, '?local=1 must return original local HTML');

    const davHeaders = { Origin: 'https://playground.example', Authorization: `Basic ${btoa('dav-user:test-password')}` };
    for (const [path, headers, expected] of [
        ['/dav/blobs/ab/test-image', davHeaders, 200],
        ['/dav/blobs/ab/missing', davHeaders, 404],
        ['/dav/blobs/ab/test-image', { Origin: davHeaders.Origin }, 401],
    ]) {
        const response = await fetch(`${origin}${path}`, { method: 'HEAD', headers, signal: AbortSignal.timeout(10000) });
        assert.equal(response.status, expected, `${path}\n${output}`);
        assert.equal(response.body, null);
        if (expected === 200) assert.equal(response.headers.get('Content-Length'), String('image-bytes'.length));
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    }
    const image = await fetch(`${origin}/dav/blobs/ab/test-image`, { headers: davHeaders, signal: AbortSignal.timeout(10000) });
    const imageBody = await image.text();
    assert.equal(image.status, 200, `${imageBody}\n${output}`);
    assert.equal(imageBody, 'image-bytes');
    console.log('Server checks passed: HTML, static assets, API errors, request isolation, random images and WebDAV over SQLite/R2');
} finally {
    if (server) {
        if (server.exitCode === null) server.kill();
        await closed;
    }
    // Delete only the unique temporary fixture, never the checkout or a user's data directory.
    assert.equal(dirname(resolve(fixture)), temporaryRoot);
    assert.ok(basename(fixture).startsWith('imgbed-header-test-'));
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
}
