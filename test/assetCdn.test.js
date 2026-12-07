import assert from 'node:assert/strict';
import { onRequest as savePage, getPageConfig } from '../functions/api/manage/sysConfig/page.js';
import { onRequest as pages } from '../functions/_middleware.js';
import { ASSET_CDN_MARKER, injectAssetCdnHtml, resolveAssetCdnConfig } from '../functions/utils/assetCdn.js';
import { memoryDatabase } from './helpers/loadFunction.js';

const key = 'manage@sysConfig@page';
const pkg = 'cloudflare-imgbed';
const registry = 'https://registry.npmjs.org/' + pkg + '/';
const cdn = 'https://cdn.jsdelivr.net/npm/' + pkg + '@';
const zstatic = 'https://s4.zstatic.net/npm/' + pkg + '@';
const jsdmirror = 'https://cdn.jsdmirror.com/npm/' + pkg + '@';
const jsDelivrTestRoutes = {
    jsdelivrFastly: 'fastly.jsdelivr.net',
    jsdelivrGcore: 'gcore.jsdelivr.net',
    jsdelivrTestingCf: 'testingcf.jsdelivr.net',
    jsdelivrQuantil: 'quantil.jsdelivr.net',
};
const providerIds = ['jsdelivr', 'jsdmirror', 'zstatic', ...Object.keys(jsDelivrTestRoutes)];
const SPA_HTML = `<!doctype html><html><head>${ASSET_CDN_MARKER}<title>Sanyue</title></head><body></body></html>`;

function manifest(commit) {
    const buildId = commit.slice(0, 20);
    return {
        schemaVersion: 1,
        packageName: pkg,
        version: '2.7.9',
        commit,
        buildId,
        packageVersion: '2.7.9-commit.g' + buildId,
        dirty: false,
        frontendDistSha256: 'c'.repeat(64),
    };
}

const a = manifest('1'.repeat(40));
const b = manifest('2'.repeat(40));
const setting = (response, id = 'assetCdn') => response.json().then(body => body.config.find(item => item.id === id));

function extractInjectedCdn(html) {
    const match = html.match(/<script data-cfasync="false">window\.__SANYUE_ASSET_CDN__=([^;]+);<\/script>/);
    return match ? JSON.parse(match[1]) : null;
}

describe('frontend asset CDN', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    let env;
    let data;
    let db;
    let local;
    let latest;
    let exact;
    let calls;
    let online;

    function ctx(url = '/', init = {}) {
        return { env, data, request: new Request(new URL(url, 'https://img.test'), init) };
    }

    async function renderSpa(path = '/', init = {}) {
        const previousCalls = calls.length;
        const context = ctx(path, init);
        context.next = () => new Response(init.method === 'HEAD' ? null : SPA_HTML, {
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                ETag: '"local-html"',
                'Content-Encoding': 'gzip',
            },
        });
        const response = await pages(context);
        assert.equal(calls.length, previousCalls, `unexpected upstream request for ${path}`);
        assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
        return response;
    }

    async function assertUntouched(path, init = {}, contentType = 'application/javascript', body = 'deployment file: ' + path) {
        const previousCalls = calls.length;
        const context = ctx(path, init);
        let reads = 0;
        context.next = () => {
            reads++;
            return new Response(init.method === 'HEAD' ? null : body, {
                headers: { 'Content-Type': contentType, ETag: '"local"' },
            });
        };
        const response = await pages(context);
        assert.equal(reads, 1, path);
        assert.equal(calls.length, previousCalls, `unexpected upstream request for ${path}`);
        assert.equal(response.headers.get('Location'), null);
        assert.equal(response.headers.get('ETag'), '"local"');
        assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
        if (init.method === 'HEAD') {
            assert.equal(response.body, null);
        } else {
            assert.equal(await response.text(), body);
        }
    }

    function admin(body) {
        return savePage(ctx('/api/manage/sysConfig/page', body === undefined ? {} : {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'Content-Type': 'application/json' },
        }));
    }

    const toggle = value => admin({ config: [{ id: 'assetCdn', value }] });
    const select = value => admin({ config: [{ id: 'assetCdnProvider', value }] });

    beforeEach(() => {
        process.env.NODE_ENV = 'development';
        db = memoryDatabase();
        local = a;
        exact = a;
        latest = a;
        online = true;
        calls = [];
        env = {
            img_url: db,
            ASSETS: {
                fetch: async url => {
                    assert.equal(new URL(url).pathname, '/.sanyue-build.json');
                    return Response.json(local);
                },
            },
        };
        data = {
            fetchAssetUpstream: async (url, init) => {
                calls.push(url);
                assert.equal(init.redirect, 'manual', 'Workers must not follow external redirects');
                if (!online) throw new Error('offline');
                assert.ok(url.startsWith(registry), `Unexpected asset proxy fetch: ${url}`);
                const found = url === registry + 'assets' ? latest : exact;
                return found
                    ? Response.json({ name: pkg, version: found.packageVersion, sanyueBuild: found })
                    : new Response(null, { status: 404 });
            },
        };
    });

    afterEach(() => {
        if (originalNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = originalNodeEnv;
        }
    });

    it('requires manual enablement, defaults to strict and injects CDN config only into SPA HTML without querying the registry', async () => {
        assert.equal(await resolveAssetCdnConfig(ctx()), null);
        assert.equal(calls.length, 0);
        const offHtml = await (await renderSpa('/')).text();
        assert.equal(extractInjectedCdn(offHtml), null);
        assert.equal(offHtml.includes(ASSET_CDN_MARKER), false);

        assert.equal((await setting(await admin())).fixed, false);
        assert.deepEqual(calls, [registry + a.packageVersion]);
        assert.equal((await toggle(true)).status, 200);

        const publicSettings = await getPageConfig(db, env);
        assert.equal(publicSettings.assetCdnPin, undefined);
        assert.equal(publicSettings.config.some(item => item.id === 'assetCdn'), false);

        calls.length = 0;
        online = false;
        const page = await renderSpa('/browse/%E7%85%A7%E7%89%87', { headers: { Accept: 'text/html' } });
        assert.equal(page.headers.get('Cache-Control'), 'no-store');
        assert.equal(page.headers.get('ETag'), null);
        assert.equal(page.headers.get('Content-Encoding'), null);
        const html = await page.text();
        assert.deepEqual(extractInjectedCdn(html), {
            base: cdn + a.packageVersion + '/frontend-dist',
            images: true,
        });
        assert.equal(calls.length, 0);

        // Static assets bypass CDN middleware completely (zero redirects, zero DB/registry calls).
        await assertUntouched('/js/test.js?token=private');
        await assertUntouched('/css/app.css', {}, 'text/css');

        // A previous deployment's pin must not survive an update or rollback to another build.
        local = b;
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        assert.equal(extractInjectedCdn(await (await renderSpa('/')).text()), null);
    });

    it('fails closed on missing/dirty manifests, short-SHA collisions, digest mismatches and unpublished versions', async () => {
        for (const [ours, theirs] of [
            [null, a],
            [{ ...a, dirty: true }, a],
            [a, null],
            [a, manifest(a.buildId + 'f'.repeat(20))],
            [a, { ...a, frontendDistSha256: 'd'.repeat(64) }],
            [a, { ...a, packageName: 'another-package' }],
            [a, { ...a, dirty: true }],
        ]) {
            local = ours;
            exact = theirs;
            const option = await setting(await admin());
            assert.deepEqual([option.value, option.fixed], [false, true]);
            assert.equal((await toggle(true)).status, 409);
            assert.equal(await db.get(key), null);
        }
        local = exact = a;
        env.CF_PAGES_COMMIT_SHA = b.commit;
        assert.equal((await toggle(true)).status, 409, 'an older copied manifest is not this Pages deployment');
        delete env.CF_PAGES_COMMIT_SHA;
        online = false;
        assert.equal((await toggle(true)).status, 409);
    });

    it('remembers the selected provider while off and across saves by older clients without enabling the CDN', async () => {
        const option = await setting(await admin(), 'assetCdnProvider');
        assert.equal(option.type, 'select');
        assert.deepEqual(option.options.map(item => item.value), providerIds);
        assert.deepEqual([option.value, option.default, option.fixed], ['jsdelivr', 'jsdelivr', false]);
        assert.equal((await select('zstatic')).status, 200);
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        assert.equal((await toggle(true)).status, 200); // legacy form with only the switch
        assert.equal((await admin({ config: [], assetCdnProvider: 'jsdelivr' })).status, 200);
        assert.deepEqual(await resolveAssetCdnConfig(ctx('/')), {
            base: zstatic + a.packageVersion + '/frontend-dist',
            images: false,
        });
        const publicSettings = await getPageConfig(db, env);
        assert.equal(publicSettings.assetCdnProvider, undefined);
        assert.ok(!publicSettings.config.some(item => item.id === 'assetCdnProvider'));
        assert.equal((await toggle(false)).status, 200);
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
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
        assert.deepEqual(await resolveAssetCdnConfig(ctx('/')), {
            base: cdn + a.packageVersion + '/frontend-dist',
            images: true,
        });
        for (const value of [null, 'https://other.example/', '__proto__', 'jsdelivrTypo']) {
            await db.put(key, JSON.stringify({ ...JSON.parse(previous), assetCdnProvider: value }));
            assert.equal((await setting(await admin())).value, false);
            assert.equal((await admin({ config: [] })).status, 200);
            assert.equal(extractInjectedCdn(await (await renderSpa('/')).text()), null);
        }
    });

    it('injects JSDMirror config into SPA HTML without intercepting static assets', async () => {
        assert.equal((await toggle(true)).status, 200);
        const before = JSON.parse(await db.get(key)).assetCdnPin;
        assert.equal((await select('jsdmirror')).status, 200);
        assert.equal((await setting(await admin(), 'assetCdnProvider')).value, 'jsdmirror');
        assert.deepEqual(JSON.parse(await db.get(key)).assetCdnPin, before);

        const html = await (await renderSpa('/index.html')).text();
        assert.deepEqual(extractInjectedCdn(html), {
            base: jsdmirror + a.packageVersion + '/frontend-dist',
            images: true,
        });

        await assertUntouched('/js/app.js');
        await assertUntouched('/css/app.css', {}, 'text/css');
        await assertUntouched('/css/app.css', { method: 'HEAD' }, 'text/css');
        await assertUntouched('/fonts/test.woff2', {}, 'font/woff2');
        await assertUntouched('/img/logo.png', {}, 'image/png');
        assert.deepEqual(calls.filter(url => url.startsWith(registry)), [registry + a.packageVersion]);
    });

    for (const mode of ['strict', 'preview']) {
        it(`offers all four jsDelivr test endpoints in ${mode} mode without changing the pinned build`, async () => {
            if (mode === 'preview') {
                Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_MODE: 'preview' });
            } else {
                process.env.NODE_ENV = 'production';
            }
            const option = await setting(await admin(), 'assetCdnProvider');
            assert.deepEqual(option.options.map(item => item.value), providerIds);
            assert.equal(option.default, 'jsdelivr');
            assert.equal((await toggle(true)).status, 200);
            const pin = JSON.parse(await db.get(key)).assetCdnPin;
            assert.equal(pin.mode, mode);
            calls.length = 0;
            latest = b;
            for (const [value, host] of Object.entries(jsDelivrTestRoutes)) {
                const { label, label_en } = option.options.find(item => item.value === value);
                assert.doesNotMatch(label, /测试线路/);
                assert.doesNotMatch(label_en, /test endpoint/i);
                assert.equal((await select(value)).status, 200);
                assert.equal((await setting(await admin(), 'assetCdnProvider')).value, value);
                const html = await (await renderSpa('/')).text();
                assert.deepEqual(extractInjectedCdn(html), {
                    base: `https://${host}/npm/${pkg}@${a.packageVersion}/frontend-dist`,
                    images: true,
                });
                assert.deepEqual(JSON.parse(await db.get(key)).assetCdnPin, pin);
            }
            assert.deepEqual(calls, []);
        });
    }

    it('switches a live preview without resolving @assets again and marks ZStatic as images: false', async () => {
        Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_MODE: 'preview' });
        local = null;
        await toggle(true);
        latest = b;
        const form = (await (await admin()).json()).config;
        form.find(item => item.id === 'assetCdnProvider').value = 'zstatic';
        assert.equal((await admin({ config: form })).status, 200);
        assert.deepEqual(calls, [registry + 'assets']);
        assert.equal((await setting(await admin(), 'assetCdnProvider')).value, 'zstatic');

        const zstaticHtml = await (await renderSpa('/dashboard')).text();
        assert.deepEqual(extractInjectedCdn(zstaticHtml), {
            base: zstatic + a.packageVersion + '/frontend-dist',
            images: false,
        });

        assert.equal((await select('jsdelivr')).status, 200);
        const jsdelivrHtml = await (await renderSpa('/dashboard')).text();
        assert.deepEqual(extractInjectedCdn(jsdelivrHtml), {
            base: cdn + a.packageVersion + '/frontend-dist',
            images: true,
        });
        assert.equal(calls.filter(url => url.startsWith(registry)).length, 1);
    });

    it('resolves @assets only on preview enable, persists the exact version and repins only after disabling', async () => {
        Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_MODE: 'preview' });
        local = null;
        assert.equal((await setting(await admin())).fixed, false);
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        assert.deepEqual(calls, []);
        assert.equal((await toggle(true)).status, 200);
        latest = b;
        assert.equal((await toggle(true)).status, 200); // unrelated or repeated save
        assert.equal((await setting(await admin())).value, true);
        assert.deepEqual(calls, [registry + 'assets']);

        const html = await (await renderSpa('/dashboard', { headers: { Accept: 'text/html', Cookie: 'session=private' } })).text();
        assert.deepEqual(extractInjectedCdn(html), {
            base: cdn + a.packageVersion + '/frontend-dist',
            images: true,
        });

        assert.equal((await toggle(false)).status, 200);
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        assert.equal((await toggle(true)).status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnPin.build.commit, b.commit);
    });

    it('cannot enable preview in production or through request headers, stored input or a Worker/Node binding', async () => {
        Object.assign(env, { ASSET_CDN_DEV_MODE: 'preview', SANYUE_LOCAL_PAGES_DEV: '1' });
        local = null;
        for (const [nodeEnv, runtime, marker] of [
            ['production', undefined, '1'],
            ['development', 'worker', '1'],
            ['development', 'node', '1'],
            ['development', undefined, undefined],
        ]) {
            process.env.NODE_ENV = nodeEnv;
            data.serverRuntime = runtime;
            env.SANYUE_LOCAL_PAGES_DEV = marker;
            assert.equal((await toggle(true)).status, 409);
            await db.put(key, JSON.stringify({ assetCdnProvider: 'jsdelivrFastly', assetCdnPin: { mode: 'preview', build: a } }));
            const request = ctx('http://localhost/?ASSET_CDN_DEV_MODE=preview', { headers: { Host: 'localhost' } });
            assert.equal(await resolveAssetCdnConfig(request), null);
            assert.equal((await toggle(false)).status, 200);
        }
        assert.deepEqual(calls, []);
    });

    it('supports local-only ASSET_CDN_DEV_BASE offline for testing unpublished frontend builds', async () => {
        Object.assign(env, { SANYUE_LOCAL_PAGES_DEV: '1', ASSET_CDN_DEV_BASE: 'http://127.0.0.1:9000/' });
        local = null;
        online = false;

        const option = await setting(await admin());
        assert.deepEqual([option.value, option.fixed], [false, false]);
        assert.match(option.tooltip, /http:\/\/127\.0\.0\.1:9000/);
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        assert.equal((await toggle(true)).status, 200);
        assert.deepEqual(calls, []);

        const jsdelivrHtml = await (await renderSpa('/')).text();
        assert.deepEqual(extractInjectedCdn(jsdelivrHtml), {
            base: 'http://127.0.0.1:9000',
            images: true,
        });

        // Provider image support flag still takes effect in local-base mode so ZStatic can be tested locally.
        assert.equal((await select('zstatic')).status, 200);
        const zstaticHtml = await (await renderSpa('/dashboard')).text();
        assert.deepEqual(extractInjectedCdn(zstaticHtml), {
            base: 'http://127.0.0.1:9000',
            images: false,
        });

        // Removing ASSET_CDN_DEV_BASE or running outside local Pages dev must never honor the local-base pin.
        for (const [nodeEnv, runtime, marker, devBase] of [
            ['production', undefined, '1', 'http://127.0.0.1:9000'],
            ['development', 'worker', '1', 'http://127.0.0.1:9000'],
            ['development', 'node', '1', 'http://127.0.0.1:9000'],
            ['development', undefined, undefined, 'http://127.0.0.1:9000'],
            ['development', undefined, '1', ''],
            ['development', undefined, '1', 'javascript:alert(1)'],
            ['development', undefined, '1', 'http://127.0.0.1:9000/?q=1'],
        ]) {
            process.env.NODE_ENV = nodeEnv;
            data.serverRuntime = runtime;
            env.SANYUE_LOCAL_PAGES_DEV = marker;
            env.ASSET_CDN_DEV_BASE = devBase;
            assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        }
        assert.deepEqual(calls, []);
    });

    it('never injects into API, uploaded HTML files, static HTML, non-marker HTML, HEAD or POST responses', async () => {
        assert.equal((await admin({ config: [], assetCdnPin: { mode: 'strict', build: b } })).status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnPin, undefined);
        assert.equal((await toggle('false')).status, 400);
        assert.equal((await toggle(true)).status, 200);
        assert.equal((await admin({ config: [{ id: 'siteTitle', value: 'Test site' }] })).status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnPin.build.commit, a.commit);
        calls.length = 0;

        // Even if an uploaded /file/*.html or /static/*.html contains the marker, never rewrite it.
        for (const url of ['/api/manage/list', '/file/evil.html', '/upload', '/random', '/dav/a', '/static/help.html']) {
            await assertUntouched(url, { headers: { Accept: 'text/html' } }, 'text/html; charset=utf-8', SPA_HTML);
        }
        await assertUntouched('/index.html', { method: 'POST' }, 'text/html; charset=utf-8', SPA_HTML);
        await assertUntouched('/index.html', { method: 'HEAD' }, 'text/html; charset=utf-8', SPA_HTML);
        // HTML without the SPA marker is left intact and never queries KV.
        await assertUntouched('/plain', {}, 'text/html; charset=utf-8', '<!doctype html><title>Plain</title>');
        // Non-200 HTML responses are never rewritten.
        const notFound = new Response(SPA_HTML, { status: 404, headers: { 'Content-Type': 'text/html' } });
        const result404 = await injectAssetCdnHtml(ctx('/missing'), notFound);
        assert.equal(result404, notFound);
        assert.deepEqual(calls, []);
    });
});
