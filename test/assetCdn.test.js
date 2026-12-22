import assert from 'node:assert/strict';
import { onRequest as savePage, getPageConfig } from '../functions/api/manage/sysConfig/page.js';
import { onRequest as pages } from '../functions/_middleware.js';
import {
    ASSET_CDN_END_MARKER,
    ASSET_CDN_START_MARKER,
    resetAssetCdnRecoveryCache,
    resolveAssetCdnConfig,
} from '../functions/utils/assetCdn.js';
import { memoryDatabase } from './helpers/loadFunction.js';

const key = 'manage@sysConfig@page';
const pkg = 'cloudflare-imgbed';
const registry = `https://registry.npmjs.org/${pkg}/`;
const cdn = `https://cdn.jsdelivr.net/npm/${pkg}@`;
const zstatic = `https://s4.zstatic.net/npm/${pkg}@`;
const jsdmirror = `https://cdn.jsdmirror.com/npm/${pkg}@`;
const providerIds = ['jsdelivr', 'jsdmirror', 'zstatic', 'jsdelivrFastly', 'jsdelivrGcore', 'jsdelivrTestingCf', 'jsdelivrQuantil'];
const SPA_HTML = [
    '<!doctype html><html><head>',
    ASSET_CDN_START_MARKER,
    '<link rel="stylesheet" href="/css/app.css">',
    '<script defer src="/js/app.js"></script>',
    ASSET_CDN_END_MARKER,
    '<title>Sanyue</title></head><body><div id="app"></div></body></html>',
].join('');

function manifest(commit) {
    const buildId = commit.slice(0, 20);
    return {
        schemaVersion: 1,
        packageName: pkg,
        version: '2.7.9',
        commit,
        buildId,
        packageVersion: `2.7.9-commit.g${buildId}`,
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
    let env;
    let data;
    let db;
    let local;
    let published;
    let calls;
    let online;
    let pendingTasks;

    function ctx(url = '/', init = {}) {
        return {
            env,
            data,
            request: new Request(new URL(url, 'https://img.test'), init),
            waitUntil: promise => pendingTasks.push(promise),
        };
    }

    async function renderSpa(path = '/', init = {}) {
        const context = ctx(path, init);
        context.next = () => new Response(init.method === 'HEAD' ? null : SPA_HTML, {
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                ETag: '"local-html"',
                'Cache-Control': 'public, max-age=60',
            },
        });
        return pages(context);
    }

    function admin(body, query = '') {
        return savePage(ctx(`/api/manage/sysConfig/page${query}`, body === undefined ? {} : {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'Content-Type': 'application/json' },
        }));
    }

    const toggle = value => admin({ config: [{ id: 'assetCdn', value }] });
    const select = value => admin({ config: [{ id: 'assetCdnProvider', value }] });

    beforeEach(() => {
        resetAssetCdnRecoveryCache();
        db = memoryDatabase();
        local = a;
        published = new Map([[a.packageVersion, a]]);
        online = true;
        calls = [];
        pendingTasks = [];
        env = {
            img_url: db,
            ASSETS: {
                fetch: async url => {
                    assert.equal(new URL(url).pathname, '/.sanyue-build.json');
                    return local ? Response.json(local) : new Response(null, { status: 404 });
                },
            },
        };
        data = {
            fetchAssetUpstream: async (url, init) => {
                calls.push(url);
                assert.equal(init.redirect, 'manual', 'Workers must not follow external redirects');
                if (!online) throw new Error('offline');
                assert.ok(url.startsWith(registry), `Unexpected upstream fetch: ${url}`);
                const version = url.slice(registry.length);
                const found = published.get(version);
                return found
                    ? Response.json({ name: pkg, version: found.packageVersion, sanyueBuild: found })
                    : new Response(null, { status: 404 });
            },
        };
    });

    it('preserves native HTML and caching when disabled or bypassed with ?local=1, and injects CDN config when enabled', async () => {
        // Loading page settings must not block on npm Registry.
        online = false;
        const pageSettingsRes = await admin();
        assert.equal(pageSettingsRes.status, 200);
        assert.deepEqual(calls, []);
        assert.equal((await setting(pageSettingsRes)).value, false);

        // Disabled CDN leaves HTML, ETag and Cache-Control untouched.
        const offRes = await renderSpa('/');
        assert.equal(offRes.headers.get('ETag'), '"local-html"');
        assert.equal(offRes.headers.get('Cache-Control'), 'public, max-age=60');
        assert.equal(await offRes.text(), SPA_HTML);

        // Enabling verifies the build once; public requests then serve CDN config offline.
        online = true;
        assert.equal((await toggle(true)).status, 200);
        assert.deepEqual(calls, [registry + a.packageVersion]);
        const publicSettings = await getPageConfig(db, env);
        assert.equal(publicSettings.assetCdnEnabled, undefined);
        assert.equal(publicSettings.assetCdnPin, undefined);

        calls.length = 0;
        online = false;
        const onRes = await renderSpa('/dashboard');
        assert.equal(onRes.headers.get('Cache-Control'), 'no-store');
        assert.equal(onRes.headers.get('ETag'), null);
        const onHtml = await onRes.text();
        assert.deepEqual(extractInjectedCdn(onHtml), {
            base: `${cdn}${a.packageVersion}/frontend-dist`,
            images: true,
        });
        assert.ok(onHtml.includes('<div id="app"></div>'));
        assert.ok(!onHtml.includes('<script defer src="/js/app.js"></script>'));
        assert.deepEqual(calls, []);

        // ?local=1 bypasses CDN and preserves original local HTML and cache headers.
        const bypassRes = await renderSpa('/systemConfig?local=1');
        assert.equal(bypassRes.headers.get('ETag'), '"local-html"');
        assert.equal(await bypassRes.text(), SPA_HTML);
    });

    it('preserves opt-in across upgrades and unrelated saves, then auto-recovers once the new build is verified', async () => {
        assert.equal((await toggle(true)).status, 200);
        calls.length = 0;

        // Upgrade deployment to commit b (not yet published to npm).
        local = b;
        const duringUpgrade = await renderSpa('/');
        assert.equal(await duringUpgrade.text(), SPA_HTML);
        await Promise.all(pendingTasks);
        pendingTasks.length = 0;
        assert.deepEqual(calls, [registry + b.packageVersion]);

        // Unrelated page settings save keeps assetCdnEnabled=true without failing with 409.
        assert.equal((await setting(await admin())).value, true);
        const saveTitle = await admin({
            config: [
                { id: 'siteTitle', value: 'Updated Title' },
                { id: 'assetCdn', value: true },
                { id: 'assetCdnProvider', value: 'jsdelivr' },
            ],
        });
        assert.equal(saveTitle.status, 200);
        assert.equal(JSON.parse(await db.get(key)).assetCdnEnabled, true);

        // Once commit b is published, background verification refreshes the pin and auto-recovers CDN.
        published.set(b.packageVersion, b);
        resetAssetCdnRecoveryCache();
        calls.length = 0;
        const firstHit = await renderSpa('/');
        assert.equal(await firstHit.text(), SPA_HTML);
        await Promise.all(pendingTasks);
        pendingTasks.length = 0;
        assert.deepEqual(calls, [registry + b.packageVersion]);

        const recoveredHtml = await (await renderSpa('/')).text();
        assert.deepEqual(extractInjectedCdn(recoveredHtml), {
            base: `${cdn}${b.packageVersion}/frontend-dist`,
            images: true,
        });
    });

    it('supports async availability checks and fails closed on missing, dirty or mismatched builds', async () => {
        const okStatus = await (await admin(undefined, '?assetCdnStatus=1')).json();
        assert.deepEqual(okStatus, { available: true, active: false, reason: 'verified' });

        for (const [ours, theirs] of [
            [null, a],
            [{ ...a, dirty: true }, a],
            [a, null],
            [a, manifest(a.buildId + 'f'.repeat(20))],
            [a, { ...a, frontendDistSha256: 'd'.repeat(64) }],
        ]) {
            local = ours;
            published = theirs ? new Map([[a.packageVersion, theirs]]) : new Map();
            const status = await (await admin(undefined, '?assetCdnStatus=1')).json();
            assert.equal(status.available, false);
            assert.equal((await toggle(true)).status, 409);
            assert.equal(await db.get(key), null);
        }

        local = a;
        published = new Map([[a.packageVersion, a]]);
        env.CF_PAGES_COMMIT_SHA = b.commit;
        assert.equal((await toggle(true)).status, 409);
    });

    it('validates providers, keeps jsDelivr routes and marks ZStatic as images: false', async () => {
        const providerOption = await setting(await admin(), 'assetCdnProvider');
        assert.deepEqual(providerOption.options.map(item => item.value), providerIds);

        assert.equal((await select('zstatic')).status, 200);
        assert.equal((await toggle(true)).status, 200);
        assert.deepEqual(await resolveAssetCdnConfig(ctx('/')), {
            base: `${zstatic}${a.packageVersion}/frontend-dist`,
            images: false,
        });

        assert.equal((await select('jsdmirror')).status, 200);
        assert.deepEqual(await resolveAssetCdnConfig(ctx('/')), {
            base: `${jsdmirror}${a.packageVersion}/frontend-dist`,
            images: true,
        });

        assert.equal((await select('jsdelivrFastly')).status, 200);
        assert.deepEqual(await resolveAssetCdnConfig(ctx('/')), {
            base: `https://fastly.jsdelivr.net/npm/${pkg}@${a.packageVersion}/frontend-dist`,
            images: true,
        });

        // Unknown providers are rejected atomically.
        const previous = await db.get(key);
        for (const bad of ['https://other.example/', '__proto__', '', null]) {
            assert.equal((await select(bad)).status, 400);
            assert.equal(await db.get(key), previous);
        }

        // Turning off remembers the selected provider.
        assert.equal((await toggle(false)).status, 200);
        assert.equal(await resolveAssetCdnConfig(ctx('/')), null);
        assert.equal((await setting(await admin(), 'assetCdnProvider')).value, 'jsdelivrFastly');
    });

    it('never injects into API, uploaded files, static assets, HEAD or POST responses', async () => {
        assert.equal((await toggle(true)).status, 200);
        for (const [path, init, contentType] of [
            ['/api/manage/list', {}, 'text/html'],
            ['/file/evil.html', {}, 'text/html'],
            ['/static/help.html', {}, 'text/html'],
            ['/js/app.js', {}, 'application/javascript'],
            ['/index.html', { method: 'HEAD' }, 'text/html'],
            ['/index.html', { method: 'POST' }, 'text/html'],
        ]) {
            const context = ctx(path, init);
            context.next = () => new Response(init.method === 'HEAD' ? null : SPA_HTML, {
                headers: { 'Content-Type': contentType, ETag: '"raw"' },
            });
            const res = await pages(context);
            assert.equal(res.headers.get('ETag'), '"raw"', path);
            if (init.method !== 'HEAD') {
                assert.equal(await res.text(), SPA_HTML, path);
            }
        }
    });
});
