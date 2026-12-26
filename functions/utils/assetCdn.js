import { validateBuildManifest } from './assetBuild.js';
import { checkDatabaseConfig, getDatabase } from './databaseAdapter.js';

export const ASSET_CDN_START_MARKER = '<!--__SANYUE_ASSET_CDN_START__-->';
export const ASSET_CDN_END_MARKER = '<!--__SANYUE_ASSET_CDN_END__-->';

const packageName = 'cloudflare-imgbed';
const registry = `https://registry.npmjs.org/${packageName}/`;
const defaultProvider = 'jsdelivr';
const recoveryCooldownMs = 5 * 60 * 1000;
const recoveryAttempts = new Map();

const providers = {
    jsdelivr: {
        label: 'jsDelivr（自动线路）',
        label_en: 'jsDelivr (automatic)',
        base: 'https://cdn.jsdelivr.net/npm/',
        supportsImages: true,
    },
    jsdmirror: {
        label: 'JSDMirror',
        label_en: 'JSDMirror',
        base: 'https://cdn.jsdmirror.com/npm/',
        supportsImages: true,
    },
    zstatic: {
        label: 'ZStatic（需已备案，图片走本站）',
        label_en: 'ZStatic (ICP required, local images)',
        base: 'https://s4.zstatic.net/npm/',
        // ZStatic filters its npm endpoint by MIME type: JS, CSS, JSON and fonts are allowed,
        // while HTML and image files (e.g. PNG/JPG) return 451.
        // See https://www.zstatic.net/guide/tech/unpkg-supported-filetypes/.
        supportsImages: false,
    },
};

const pageSettingsKey = 'manage@sysConfig@page';
const nonSpaPrefix = /^\/(?:api|file|upload|dav|random|static)(?:\/|$)/;

function serializeInlineJson(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

export function isAssetCdnProvider(value) {
    return typeof value === 'string' && Object.hasOwn(providers, value);
}

export function isAssetCdnEnabled(stored) {
    return stored.assetCdnEnabled === true;
}

export function resetAssetCdnRecoveryCache() {
    recoveryAttempts.clear();
}

function cleanBuild(value) {
    try {
        const build = validateBuildManifest(value);
        return build.packageName === packageName && !build.dirty ? build : null;
    } catch {
        return null;
    }
}

function sameBuild(a, b) {
    return Boolean(
        a && b
        && a.packageVersion === b.packageVersion
        && a.commit === b.commit
        && a.frontendDistSha256 === b.frontendDistSha256,
    );
}

async function localBuild(context) {
    try {
        if (context.data?.readAssetBuild) {
            return cleanBuild(await context.data.readAssetBuild());
        }
        // Use the deployment's own asset binding, never a URL or manifest from the client.
        const response = await context.env.ASSETS.fetch(new URL('/.sanyue-build.json', context.request.url).href);
        if (!response.ok) {
            return null;
        }
        const build = cleanBuild(await response.json());
        // A stale copied manifest must not identify a different Pages deployment.
        if (!context.data?.serverRuntime && context.env.CF_PAGES_COMMIT_SHA
            && context.env.CF_PAGES_COMMIT_SHA !== build?.commit) {
            return null;
        }
        return build;
    } catch {
        return null;
    }
}

async function officialBuild(context, packageVersion) {
    const externalFetch = context.data?.fetchAssetUpstream ?? fetch;
    const response = await externalFetch(registry + packageVersion, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
        await response.body?.cancel();
        return null;
    }
    const metadata = await response.json();
    const build = cleanBuild(metadata.sanyueBuild);
    return build
        && metadata.name === packageName
        && metadata.version === build.packageVersion
        && packageVersion === build.packageVersion
        ? build
        : null;
}

async function persistVerifiedPin(env, build) {
    const db = getDatabase(env);
    const raw = await db.get(pageSettingsKey);
    const current = raw ? JSON.parse(raw) : {};
    if (!isAssetCdnEnabled(current)) {
        return false;
    }
    if (sameBuild(cleanBuild(current.assetCdnPin?.build), build)) {
        return true;
    }
    current.assetCdnEnabled = true;
    current.assetCdnPin = { build };
    await db.put(pageSettingsKey, JSON.stringify(current));
    return true;
}

async function recoverAssetCdnPin(context, local) {
    const cacheKey = `${local.commit}:${local.frontendDistSha256}`;
    const now = Date.now();
    const lastAttempt = recoveryAttempts.get(cacheKey);
    if (lastAttempt && now - lastAttempt < recoveryCooldownMs) {
        return;
    }
    recoveryAttempts.set(cacheKey, now);
    try {
        const official = await officialBuild(context, local.packageVersion);
        if (official && sameBuild(local, official)) {
            await persistVerifiedPin(context.env, official);
        }
    } catch {
        // The registry can be temporarily unreachable; keep serving local assets and retry later.
    }
}

/**
 * Fast local-only status used by GET /api/manage/sysConfig/page so opening Page Settings
 * never blocks on an external npm Registry lookup.
 */
export async function getAssetCdnFastState(context, stored = {}) {
    const enabled = isAssetCdnEnabled(stored);
    const providerId = stored.assetCdnProvider ?? defaultProvider;
    const validProvider = isAssetCdnProvider(providerId);
    const local = await localBuild(context);
    return {
        enabled: enabled && validProvider,
        fixed: !local && !enabled,
    };
}

/**
 * Verifies the deployment's local build against the official npm Registry.
 * Called asynchronously by the settings page status check and synchronously when newly enabling CDN.
 */
export async function verifyAssetCdnBuild(context, stored = {}, { autoPersist = false } = {}) {
    const local = await localBuild(context);
    if (!local) {
        return { available: false, build: null, reason: 'missing_manifest' };
    }
    const existingPin = cleanBuild(stored.assetCdnPin?.build);
    if (sameBuild(existingPin, local)) {
        return { available: true, build: existingPin, reason: 'verified' };
    }
    try {
        const official = await officialBuild(context, local.packageVersion);
        if (official && sameBuild(local, official)) {
            if (autoPersist && isAssetCdnEnabled(stored)) {
                await persistVerifiedPin(context.env, official);
            }
            return { available: true, build: official, reason: 'verified' };
        }
        return { available: false, build: null, reason: 'unverified' };
    } catch {
        return { available: false, build: null, reason: 'unreachable' };
    }
}

export function assetCdnSettings({ enabled, fixed }, providerId = defaultProvider) {
    const validProvider = isAssetCdnProvider(providerId);
    return [{
        category: '全局设置',
        category_en: 'Global Settings',
        id: 'assetCdn',
        type: 'boolean',
        label: '前端资源 CDN',
        label_en: 'Frontend asset CDN',
        default: false,
        value: enabled && validProvider,
        fixed,
        tooltip: '通过 CDN 加载网页脚本、样式、字体和内置图片，加载失败时自动改用本站资源',
        tooltip_en: 'Load scripts, styles, fonts and built-in images from a CDN and fall back to this site if loading fails',
    }, {
        category: '全局设置',
        category_en: 'Global Settings',
        id: 'assetCdnProvider',
        type: 'select',
        label: 'CDN 服务商',
        label_en: 'CDN provider',
        default: defaultProvider,
        value: validProvider ? providerId : defaultProvider,
        fixed: false,
        options: Object.entries(providers).map(([value, { label, label_en = label }]) => ({ value, label, label_en })),
        tooltip: '<ul class="tooltip-help-list"><li>jsDelivr 和 JSDMirror 支持脚本、样式、字体和内置图片</li><li>ZStatic 仅限已备案域名使用，内置图片仍从本站加载</li></ul>',
        tooltip_en: '<ul class="tooltip-help-list"><li>jsDelivr and JSDMirror serve scripts, styles, fonts and built-in images</li><li>ZStatic requires an ICP filing and loads built-in images from your site</li></ul>',
    }];
}

export async function resolveAssetCdnConfig(context) {
    try {
        if (!checkDatabaseConfig(context?.env ?? {}).configured) {
            return null;
        }
        const record = await getDatabase(context.env).get(pageSettingsKey);
        if (!record) {
            return null;
        }
        const stored = JSON.parse(record);
        if (!isAssetCdnEnabled(stored)) {
            return null;
        }
        const providerId = stored.assetCdnProvider ?? defaultProvider;
        if (!isAssetCdnProvider(providerId)) {
            return null;
        }
        const local = await localBuild(context);
        if (!local) {
            return null;
        }
        const pinned = cleanBuild(stored.assetCdnPin?.build);
        if (!sameBuild(pinned, local)) {
            // Deployment upgraded while CDN remains opted in: serve local assets now and
            // asynchronously verify the new release in the background to auto-recover CDN.
            const task = recoverAssetCdnPin(context, local);
            if (typeof context.waitUntil === 'function') {
                context.waitUntil(task);
            } else {
                task.catch(() => {});
            }
            return null;
        }
        const provider = providers[providerId];
        return {
            base: `${provider.base}${packageName}@${pinned.packageVersion}/frontend-dist`,
            images: provider.supportsImages !== false,
        };
    } catch {
        return null;
    }
}

// When CDN is disabled or bypassed via ?local=1, return the original response untouched (preserving
// ETag, Cache-Control, Content-Length and native <link>/<script defer> tags).
// When CDN is active and verified, replace the SPA HTML marker block with window.__SANYUE_ASSET_CDN__.
export async function injectAssetCdnHtml(context, response) {
    if (!response || response.status !== 200) {
        return response;
    }
    const request = context?.request;
    if (!request || request.method !== 'GET') {
        return response;
    }
    const url = new URL(request.url);
    if (url.searchParams.get('local') === '1' || nonSpaPrefix.test(url.pathname)) {
        return response;
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('text/html')) {
        return response;
    }

    const cdnConfig = await resolveAssetCdnConfig(context);
    if (!cdnConfig) {
        return response;
    }

    const html = await response.text();
    const startIdx = html.indexOf(ASSET_CDN_START_MARKER);
    const endIdx = startIdx !== -1
        ? html.indexOf(ASSET_CDN_END_MARKER, startIdx + ASSET_CDN_START_MARKER.length)
        : -1;

    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');

    if (startIdx === -1 || endIdx === -1) {
        return new Response(html, {
            status: response.status,
            statusText: response.statusText,
            headers,
        });
    }

    headers.delete('etag');
    headers.set('cache-control', 'no-store');

    const injection = `<script data-cfasync="false">window.__SANYUE_ASSET_CDN__=${serializeInlineJson(cdnConfig)};</script>`;
    const rewritten = html.slice(0, startIdx)
        + injection
        + html.slice(endIdx + ASSET_CDN_END_MARKER.length);

    return new Response(rewritten, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}
