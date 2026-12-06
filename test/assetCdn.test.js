import assert from 'node:assert/strict';
import { onRequest as savePage, getPageConfig } from '../functions/api/manage/sysConfig/page.js';
import { onRequest as pages } from '../functions/_middleware.js';
import { serveAssetCdn } from '../functions/utils/assetCdn.js';
import { memoryDatabase } from './helpers/loadFunction.js';

const key = 'manage@sysConfig@page';
const pkg = 'cloudflare-imgbed';
const registry = 'https://registry.npmjs.org/' + pkg + '/';
const cdn = 'https://cdn.jsdelivr.net/npm/' + pkg + '@';
const zstatic = 'https://s4.zstatic.net/npm/' + pkg + '@';
const jsdmirror = 'https://cdn.jsdmirror.com/npm/' + pkg + '@';
const jsDelivrTestRoutes = {
    jsdelivrFastly: 'fastly.jsdelivr.net', jsdelivrGcore: 'gcore.jsdelivr.net',
    jsdelivrTestingCf: 'testingcf.jsdelivr.net', jsdelivrQuantil: 'quantil.jsdelivr.net',
};
const providerIds = ['jsdelivr', 'jsdmirror', 'zstatic', ...Object.keys(jsDelivrTestRoutes)];
function manifest(commit) {
    const buildId = commit.slice(0, 20);
    return { schemaVersion: 1, packageName: pkg, version: '2.7.9', commit, buildId,
        packageVersion: '2.7.9-commit.g' + buildId, dirty: false, frontendDistSha256: 'c'.repeat(64) };
}
const a = manifest('1'.repeat(40));
const b = manifest('2'.repeat(40));
const setting = (response, id = 'assetCdn') => response.json().then(body => body.config.find(item => item.id === id));

describe('frontend asset CDN', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    let env, data, db, local, latest, exact, calls, online;
    function ctx(url = '/', init = {}) {
        return { env, data, request: new Request(new URL(url, 'https://img.test'), init) };
    }
    async function assertLocal(path, init = {}) {
        const previousCalls = calls.length;
        const context = ctx(path, init);
        let reads = 0;
        context.next = () => {
            reads++;
            return new Response(init.method === 'HEAD' ? null : 'deployment file: ' + path, { headers: { ETag: '"local"' } });
        };
        const response = await pages(context);
        assert.equal(reads, 1, path);
        assert.equal(calls.length, previousCalls, `unexpected upstream request for ${path}`);
        assert.equal(response.headers.get('Location'), null);
        assert.equal(response.headers.get('ETag'), '"local"');
        assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
        if (init.method === 'HEAD') assert.equal(response.body, null);
        else assert.equal(await response.text(), 'deployment file: ' + path);
    }
    function admin(body) {
        return savePage(ctx('/api/manage/sysConfig/page', body === undefined ? {} : {
            method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
        }));
    }
    const toggle = value => admin({ config: [{ id: 'assetCdn', value }] });
    const select = value => admin({ config: [{ id: 'assetCdnProvider', value }] });
    beforeEach(() => {
        process.env.NODE_ENV = 'development';
        db = memoryDatabase(); local = a; exact = a; latest = a; online = true; calls = [];
        env = { img_url: db, ASSETS: { fetch: async url => {
            assert.equal(new URL(url).pathname, '/.sanyue-build.json');
            return Response.json(local);
        } } };
        data = { fetchAssetUpstream: async (url, init) => {
            calls.push(url);
            assert.equal(init.redirect, 'manual', 'Workers must not follow external redirects');
            if (!online) throw new Error('offline');
            assert.ok(url.startsWith(registry), `Unexpected asset proxy fetch: ${url}`);
            const found = url === registry + 'assets' ? latest : exact;
            return found ? Response.json({ name: pkg, version: found.packageVersion, sanyueBuild: found })
                : new Response(null, { status: 404 });
        } };
    });
    afterEach(() => {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalNodeEnv;
    });

    it('requires manual enablement, defaults to strict and never queries the registry on public requests', async () => {
        assert.equal(await serveAssetCdn(ctx()), null);
        assert.equal(calls.length, 0);
        assert.equal((await setting(await admin())).fixed, false);
        assert.deepEqual(calls, [registry + a.packageVersion]);
        assert.equal((await toggle(true)).status, 200);
        await assertLocal('/browse/%E7%85%A7%E7%89%87', { headers: { Accept: 'text/html' } });
        const publicSettings = await getPageConfig(db, env);
        assert.equal(publicSettings.assetCdnPin, undefined);
        assert.equal(publicSettings.config.some(item => item.id === 'assetCdn'), false);
        calls.length = 0; online = false;
        const response = await serveAssetCdn(ctx('/js/test.js?token=private'));
        assert.equal(response.headers.get('Location'), cdn + a.packageVersion + '/frontend-dist/js/test.js');
        assert.equal(calls.length, 0);
        local = b; // A previous deployment's pin must not survive an update or rollback to another build.
        assert.equal(await serveAssetCdn(ctx('/js/test.js')), null);
    });

    it('fails closed on missing/dirty manifests, short-SHA collisions, digest mismatches and unpublished versions', async () => {
        for (const [ours, theirs] of [[null, a], [{ ...a, dirty: true }, a], [a, null],
            [a, manifest(a.buildId + 'f'.repeat(20))], [a, { ...a, frontendDistSha256: 'd'.repeat(64) }],
            [a, { ...a, packageName: 'another-package' }], [a, { ...a, dirty: true }]]) {
            local = ours; exact = theirs;
            const option = await setting(await admin());
            assert.deepEqual([option.value, option.fixed], [false, true]);
            assert.equal((await toggle(true)).status, 409);
            assert.equal(await db.get(key), null);
        }
        local = exact = a; env.CF_PAGES_COMMIT_SHA = b.commit;
        assert.equal((await toggle(true)).status, 409, 'an older copied manifest is not this Pages deployment');
        delete env.CF_PAGES_COMMIT_SHA; online = false;
        assert.equal((await toggle(true)).status, 409);
    });

    it('remembers the selected provider while off and across saves by older clients without enabling the CDN', async () => {
        const option = await setting(await admin(), 'assetCdnProvider');
        assert.equal(option.type, 'select');
        assert.deepEqual(option.options.map(item => item.value), providerIds);
        assert.deepEqual([option.value, option.default, option.fixed], ['jsdelivr', 'jsdelivr', false]);
        assert.equal((await select('zstatic')).status, 200);
        assert.equal(await serveAssetCdn(ctx('/js/app.js')), null);
        assert.equal((await toggle(true)).status, 200); // legacy form with only the switch
        assert.equal((await admin({ config: [], assetCdnProvider: 'jsdelivr' })).status, 200);
        const js = () => serveAssetCdn(ctx('/js/app.js')).then(r => r?.headers.get('Location'));
        assert.equal(await js(), zstatic + a.packageVersion + '/frontend-dist/js/app.js');
        const publicSettings = await getPageConfig(db, env);
        assert.equal(publicSettings.assetCdnProvider, undefined);
        assert.ok(!publicSettings.config.some(item => item.id === 'assetCdnProvider'));
        assert.equal((await toggle(false)).status, 200);
        assert.equal(await js(), undefined);
        assert.equal((await setting(await admin(), 'assetCdnProvider')).value, 'zstatic');
        local = null;
        assert.equal((await setting(await admin(), 'assetCdnProvider')).fixed, true);
        assert.equal((await toggle(true)).status, 409);
    });

    it('rejects unknown providers atomically and never takes an upstream URL from stored or client input', async () => {
        assert.equal((await toggle(true)).status, 200);
        const previous = await db.get(key);
        for (const value of ['https://other.example/', '__proto__', 'constructor', '', null, 1, {}, 'npmmirror', 'jsdelivrTypo']) {
            const response = await admin({ config: [{ id: 'assetCdn', value: false }, { id: 'assetCdnProvider', value }] });
            assert.equal(response.status, 400);
            assert.equal(await db.get(key), previous);
        }
        // Legacy pins with no provider still use the default. An explicitly invalid/unavailable choice never does.
        assert.equal((await serveAssetCdn(ctx('/js/app.js'))).headers.get('Location'), cdn + a.packageVersion + '/frontend-dist/js/app.js');
        for (const value of [null, 'https://other.example/', '__proto__', 'jsdelivrTypo']) {
            await db.put(key, JSON.stringify({ ...JSON.parse(previous), assetCdnProvider: value }));
            assert.equal((await setting(await admin())).value, false);
            assert.equal((await admin({ config: [] })).status, 200);
            await assertLocal('/js/app.js');
        }
    });

    it('uses JSDMirror for browser redirects without server-side CDN fetching', async () => {
        assert.equal((await toggle(true)).status, 200);
        const before = JSON.parse(await db.get(key)).assetCdnPin;
        assert.equal((await select('jsdmirror')).status, 200);
        assert.equal((await setting(await admin(), 'assetCdnProvider')).value, 'jsdmirror');
        assert.deepEqual(JSON.parse(await db.get(key)).assetCdnPin, before);
        const dist = a.packageVersion + '/frontend-dist';
        await assertLocal('/index.html');
        await assertLocal('/css/app.css');
        await assertLocal('/css/app.css', { method: 'HEAD' });
        for (const path of ['/js/app.js', '/fonts/test.woff2', '/img/logo.png']) {
            const response = await serveAssetCdn(ctx(path + '?private=true'));
            assert.equal(response.status, 302);
            assert.equal(response.headers.get('Location'), jsdmirror + dist + path);
        }
        assert.deepEqual(calls.filter(url => url.startsWith(registry)), [registry + a.packageVersion]);
    });

    for (const mode of ['strict', 'preview']) {
        it(`offers all four jsDelivr test endpoints in ${mode} mode without changing the pinned build`, async () => {
            if (mode === 'preview') Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_MODE: 'preview' });
            else process.env.NODE_ENV = 'production';
            const option = await setting(await admin(), 'assetCdnProvider');
            assert.deepEqual(option.options.map(item => item.value), providerIds);
            assert.equal(option.default, 'jsdelivr');
            assert.equal((await toggle(true)).status, 200);
            const pin = JSON.parse(await db.get(key)).assetCdnPin;
            assert.equal(pin.mode, mode);
            calls.length = 0; latest = b;
            for (const [value, host] of Object.entries(jsDelivrTestRoutes)) {
                const { label, label_en } = option.options.find(item => item.value === value);
                assert.doesNotMatch(label, /测试线路/);
                assert.doesNotMatch(label_en, /test endpoint/i);
                assert.equal((await select(value)).status, 200);
                assert.equal((await setting(await admin(), 'assetCdnProvider')).value, value);
                const js = await serveAssetCdn(ctx('/js/app.js'));
                assert.equal(js.status, 302);
                assert.equal(js.headers.get('Location'), `https://${host}/npm/${pkg}@${a.packageVersion}/frontend-dist/js/app.js`);
                await assertLocal('/css/app.css');
                assert.deepEqual(JSON.parse(await db.get(key)).assetCdnPin, pin);
            }
            assert.deepEqual(calls, []);
        });
    }

    it('switches a live preview without resolving @assets again and routes only supported types to ZStatic', async () => {
        Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_MODE: 'preview' });
        local = null;
        await toggle(true);
        latest = b;
        const form = (await (await admin()).json()).config;
        form.find(item => item.id === 'assetCdnProvider').value = 'zstatic';
        assert.equal((await admin({ config: form })).status, 200);
        assert.deepEqual(calls, [registry + 'assets']);
        assert.equal((await setting(await admin(), 'assetCdnProvider')).value, 'zstatic');
        for (const path of ['/js/app.js', '/js/app.js.map', '/entry/loader.js', '/fonts/ui.woff2', '/fonts/ui.ttf']) {
            const redirect = await serveAssetCdn(ctx(path + '?private=1'));
            assert.equal(redirect.status, 302);
            assert.equal(redirect.headers.get('Location'), zstatic + a.packageVersion + '/frontend-dist' + path);
            assert.equal(redirect.headers.get('Cache-Control'), 'no-store');
        }
        for (const path of ['/img/bg.jpg', '/static/media/logo.png', '/js/app.js.gz', '/entry/loader.css']) {
            await assertLocal(path);
            await assertLocal(path, { method: 'HEAD' });
        }
        await assertLocal('/dashboard', { headers: { Accept: 'text/html' } });
        assert.equal((await select('jsdelivr')).status, 200);
        assert.equal((await serveAssetCdn(ctx('/js/app.js'))).headers.get('Location'), cdn + a.packageVersion + '/frontend-dist/js/app.js');
        assert.equal(calls.filter(url => url.startsWith(registry)).length, 1);
    });

    it('resolves @assets only on preview enable, persists the exact version and repins only after disabling', async () => {
        Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_MODE: 'preview' }); local = null;
        assert.equal((await setting(await admin())).fixed, false);
        assert.equal(await serveAssetCdn(ctx('/js/test.js')), null);
        assert.deepEqual(calls, []);
        assert.equal((await toggle(true)).status, 200);
        latest = b;
        assert.equal((await toggle(true)).status, 200); // unrelated or repeated save
        assert.equal((await setting(await admin())).value, true);
        assert.deepEqual(calls, [registry + 'assets']);
        await assertLocal('/dashboard', { headers: { Accept: 'text/html', Cookie: 'session=private' } });
        for (const path of ['/index.html', '/css/app.css', '/entry/ui.CSS', '/static/help.html', '/css/app.css.gz']) {
            await assertLocal(path);
            await assertLocal(path, { method: 'HEAD' });
        }
        for (const asset of ['js/chunk.js', 'entry/loader.js', 'fonts/test.woff2', 'img/test.png', 'static/media/logo.png']) {
            const redirect = await serveAssetCdn(ctx('/' + asset + '?secret=1'));
            assert.equal(redirect.headers.get('Location'), cdn + a.packageVersion + '/frontend-dist/' + asset);
            assert.equal(redirect.headers.get('Cache-Control'), 'no-store');
        }
        assert.equal((await toggle(false)).status, 200);
        assert.equal(await serveAssetCdn(ctx()), null);
        assert.equal((await toggle(true)).status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnPin.build.commit, b.commit);
    });

    it('cannot enable preview in production or through request headers, stored input or a Worker/Node binding', async () => {
        Object.assign(env, { ASSET_CDN_DEV_MODE: 'preview', SANYUE_LOCAL_PAGES_DEV: '1' });
        local = null;
        for (const [nodeEnv, runtime, marker] of [['production', undefined, '1'], ['development', 'worker', '1'],
            ['development', 'node', '1'], ['development', undefined, undefined]]) {
            process.env.NODE_ENV = nodeEnv; data.serverRuntime = runtime; env.SANYUE_LOCAL_PAGES_DEV = marker;
            assert.equal((await toggle(true)).status, 409);
            await db.put(key, JSON.stringify({ assetCdnProvider: 'jsdelivrFastly', assetCdnPin: { mode: 'preview', build: a } }));
            const request = ctx('http://localhost/js/test.js?ASSET_CDN_DEV_MODE=preview', { headers: { Host: 'localhost' } });
            assert.equal(await serveAssetCdn(request), null);
            assert.equal((await toggle(false)).status, 200);
        }
        assert.deepEqual(calls, []);
    });

    it('does not touch API, uploads, WebDAV, metadata, state-changing requests or old clients’ other settings', async () => {
        assert.equal((await admin({ config: [], assetCdnPin: { mode: 'strict', build: b } })).status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnPin, undefined);
        assert.equal((await toggle('false')).status, 400);
        assert.equal((await toggle(true)).status, 200);
        assert.equal((await admin({ config: [{ id: 'siteTitle', value: 'Test site' }] })).status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnPin.build.commit, a.commit);
        calls.length = 0;
        for (const url of ['/api/manage/list', '/file/private.jpg', '/upload', '/random', '/dav/a', '/.sanyue-build.json', '/js/%2funknown', '/_headers']) {
            assert.equal(await serveAssetCdn(ctx(url, { headers: { Accept: 'text/html' } })), null, url);
        }
        assert.equal(await serveAssetCdn(ctx('/index.html', { method: 'POST' })), null);
        assert.deepEqual(calls, []);
    });
});
