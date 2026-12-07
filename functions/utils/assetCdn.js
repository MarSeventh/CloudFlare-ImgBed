import { validateBuildManifest } from './assetBuild.js';
import { getDatabase } from './databaseAdapter.js';

export const ASSET_CDN_MARKER = '<!--__SANYUE_ASSET_CDN__-->';

const packageName = 'cloudflare-imgbed';
const registry = `https://registry.npmjs.org/${packageName}/`;
const defaultProvider = 'jsdelivr';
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
        label: 'ZStatic（未备案网站禁用）',
        label_en: 'ZStatic (ICP filing required)',
        base: 'https://s4.zstatic.net/npm/',
        // ZStatic filters its npm endpoint by MIME type: JS, CSS, JSON and fonts are allowed,
        // while HTML and image files (e.g. PNG/JPG) return 451.
        // See https://www.zstatic.net/guide/tech/unpkg-supported-filetypes/.
        supportsImages: false,
    },
    // jsDelivr calls these testing endpoints, not production routes: https://github.com/jsdelivr/jsdelivr/issues/18656.
    jsdelivrFastly: jsDelivrTestEndpoint('Fastly'),
    jsdelivrGcore: jsDelivrTestEndpoint('Gcore'),
    jsdelivrTestingCf: jsDelivrTestEndpoint('TestingCF'),
    jsdelivrQuantil: jsDelivrTestEndpoint('Quantil'),
};
const pageSettingsKey = 'manage@sysConfig@page';
const nonSpaPrefix = /^\/(?:api|file|upload|dav|random|static)(?:\/|$)/;

function jsDelivrTestEndpoint(name) {
    return {
        label: `jsDelivr / ${name}`,
        label_en: `jsDelivr / ${name}`,
        base: `https://${name.toLowerCase()}.jsdelivr.net/npm/`,
        supportsImages: true,
    };
}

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

function isLocalPagesDev(context) {
    // Wrangler substitutes NODE_ENV at bundle time. Only the local Pages dev launcher supplies
    // the second binding; neither production env vars nor a localhost Host header enable dev modes.
    return process.env.NODE_ENV === 'development'
        && !context.data?.serverRuntime
        && context.env.SANYUE_LOCAL_PAGES_DEV === '1';
}

function localDevCdnBase(context) {
    if (!isLocalPagesDev(context)) {
        return null;
    }
    const raw = typeof context.env.ASSET_CDN_DEV_BASE === 'string'
        ? context.env.ASSET_CDN_DEV_BASE.trim()
        : '';
    if (!raw) {
        return null;
    }
    try {
        const parsed = new URL(raw);
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            || parsed.username || parsed.password || parsed.search || parsed.hash) {
            return null;
        }
        return parsed.href.replace(/\/+$/, '');
    } catch {
        return null;
    }
}

function assetCdnMode(context) {
    if (localDevCdnBase(context)) {
        return 'local-base';
    }
    return isLocalPagesDev(context) && context.env.ASSET_CDN_DEV_MODE === 'preview'
        ? 'preview' : 'strict';
}

async function officialBuild(context, selector) {
    const externalFetch = context.data?.fetchAssetUpstream ?? fetch;
    const response = await externalFetch(registry + selector, {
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
    return build && metadata.name === packageName && metadata.version === build.packageVersion
        && (selector === 'assets' || selector === build.packageVersion) ? build : null;
}

// The private pin is written only by a successful admin save. Never follow @assets on a page request.
async function activePin(context, pin, mode) {
    const build = cleanBuild(pin?.build);
    if (!build || pin.mode !== mode) {
        return null;
    }
    if (pin.mode === 'preview') {
        return build;
    }
    return sameBuild(build, await localBuild(context)) ? build : null;
}

// Called by the authenticated settings route, not by public userConfig. A preview GET must not resolve the tag.
export async function assetCdnAvailability(context, pin, enabling = false) {
    const mode = assetCdnMode(context);
    if (mode === 'local-base') {
        const devBase = localDevCdnBase(context);
        return {
            mode,
            devBase,
            enabled: pin?.mode === 'local-base',
            available: Boolean(devBase),
        };
    }
    const active = await activePin(context, pin, mode);
    if (active) {
        return { mode, build: active, enabled: true, available: true };
    }
    if (mode === 'preview' && !enabling) {
        return { mode, enabled: false, available: true };
    }
    const local = mode === 'strict' ? await localBuild(context) : null;
    if (mode === 'strict' && !local) {
        return { mode, enabled: false, available: false };
    }
    try {
        const build = await officialBuild(context, local?.packageVersion ?? 'assets');
        if (build && (mode === 'preview' || sameBuild(local, build))) {
            return { mode, build, enabled: false, available: true };
        }
    } catch {
        // The registry can be temporarily unreachable. Never substitute another version.
    }
    return { mode, enabled: false, available: false };
}

export function assetCdnSettings({ mode, devBase, enabled, available }, providerId = defaultProvider) {
    const common = { category: '全局设置', category_en: 'Global Settings', fixed: !available };
    const validProvider = isAssetCdnProvider(providerId);
    const toggleTooltip = mode === 'local-base'
        ? `本地模拟 CDN：开启并保存后前端直连本地调试地址（${devBase}），用于联调未发布的前端产物；关闭该端口可验证自动回退。`
        : mode === 'preview'
            ? '本地预览：开启并保存时锁定最新发布的官方 CDN 资源；页面 HTML 使用当前部署，静态资源由前端直连 CDN 并在失败时自动回退本站。'
            : '仅当本次部署与官方已发布构建完全匹配时可开启；开启后前端直连 CDN 加载静态资源，失败时自动回退本站。';
    const toggleTooltipEn = mode === 'local-base'
        ? `Local mock CDN: enabling and saving serves frontend assets directly from ${devBase} for testing unpublished builds; stop that server to test automatic fallback.`
        : mode === 'preview'
            ? 'Local preview: enabling and saving pins the latest official release for CDN assets. The entry HTML comes from this deployment, and static assets fall back to this site on load failure.'
            : 'Requires a matching official build. Frontend loads static assets directly from the selected CDN and falls back to this site on failure.';
    return [{
        ...common,
        id: 'assetCdn',
        type: 'boolean',
        label: '前端资源 CDN',
        label_en: 'Frontend asset CDN',
        default: false,
        value: enabled && validProvider,
        tooltip: toggleTooltip,
        tooltip_en: toggleTooltipEn,
    }, {
        ...common,
        id: 'assetCdnProvider',
        type: 'select',
        label: 'CDN 服务商',
        label_en: 'CDN provider',
        default: defaultProvider,
        value: validProvider ? providerId : defaultProvider,
        options: Object.entries(providers).map(([value, { label, label_en = label }]) => ({ value, label, label_en })),
        tooltip: '浏览器直连所选 CDN，切换线路不更换已锁定的版本；加载失败时自动回退本站。页面 HTML 及所选 CDN 不支持的文件由本站提供。ZStatic 禁止未备案与违规网站使用。',
        tooltip_en: 'Browsers connect directly to the selected CDN using the pinned version and fall back to this site on failure. HTML and unsupported file types are served by this site. ZStatic prohibits sites without an ICP filing and non-compliant sites.',
    }];
}

export async function resolveAssetCdnConfig(context) {
    try {
        if (!context?.env?.img_url && !context?.env?.img_d1) {
            return null;
        }
        const record = await getDatabase(context.env).get(pageSettingsKey);
        if (!record) {
            return null;
        }
        const { assetCdnPin, assetCdnProvider = defaultProvider } = JSON.parse(record);
        if (!isAssetCdnProvider(assetCdnProvider)) {
            return null;
        }
        const provider = providers[assetCdnProvider];
        const mode = assetCdnMode(context);
        if (mode === 'local-base') {
            const devBase = localDevCdnBase(context);
            if (!devBase || assetCdnPin?.mode !== 'local-base') {
                return null;
            }
            return {
                base: devBase,
                images: provider.supportsImages !== false,
            };
        }
        const build = await activePin(context, assetCdnPin, mode);
        if (!build) {
            return null;
        }
        return {
            base: `${provider.base}${packageName}@${build.packageVersion}/frontend-dist`,
            images: provider.supportsImages !== false,
        };
    } catch {
        return null;
    }
}

// Injects the active CDN config into SPA index.html so the browser fetches static assets directly
// from the CDN with zero per-asset redirects or KV reads, and can fall back to same-origin on error.
export async function injectAssetCdnHtml(context, response) {
    if (!response || response.status !== 200) {
        return response;
    }
    const request = context?.request;
    if (!request || request.method !== 'GET') {
        return response;
    }
    const { pathname } = new URL(request.url);
    if (nonSpaPrefix.test(pathname)) {
        return response;
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('text/html')) {
        return response;
    }

    const html = await response.text();
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');

    if (!html.includes(ASSET_CDN_MARKER)) {
        return new Response(html, {
            status: response.status,
            statusText: response.statusText,
            headers,
        });
    }

    const cdnConfig = await resolveAssetCdnConfig(context);
    headers.delete('etag');
    headers.set('cache-control', 'no-store');

    const injection = cdnConfig
        ? `<script data-cfasync="false">window.__SANYUE_ASSET_CDN__=${serializeInlineJson(cdnConfig)};</script>`
        : '';
    const rewritten = html.replace(ASSET_CDN_MARKER, () => injection);

    return new Response(rewritten, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}
