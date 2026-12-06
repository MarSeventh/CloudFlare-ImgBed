import { validateBuildManifest } from './assetBuild.js';
import { getDatabase } from './databaseAdapter.js';

const packageName = 'cloudflare-imgbed';
const registry = `https://registry.npmjs.org/${packageName}/`;
const defaultProvider = 'jsdelivr';
const providers = {
    jsdelivr: {
        label: 'jsDelivr（自动线路）', label_en: 'jsDelivr (automatic)', base: 'https://cdn.jsdelivr.net/npm/',
    },
    jsdmirror: {
        label: 'JSDMirror', label_en: 'JSDMirror',
        base: 'https://cdn.jsdmirror.com/npm/',
    },
    zstatic: {
        label: 'ZStatic（未备案网站禁用）', label_en: 'ZStatic (ICP filing required)', base: 'https://s4.zstatic.net/npm/',
        // ZStatic filters its npm endpoint by MIME type. Route only known supported build
        // outputs there; e.g. HTML and PNG return 451. See https://www.zstatic.net/guide/tech/unpkg-supported-filetypes/.
        supportedFiles: /\.(?:js|mjs|json|map|woff2?|ttf|otf)$/i,
    },
    // jsDelivr calls these testing endpoints, not production routes: https://github.com/jsdelivr/jsdelivr/issues/18656.
    jsdelivrFastly: jsDelivrTestEndpoint('Fastly'),
    jsdelivrGcore: jsDelivrTestEndpoint('Gcore'),
    jsdelivrTestingCf: jsDelivrTestEndpoint('TestingCF'),
    jsdelivrQuantil: jsDelivrTestEndpoint('Quantil'),
};
const pageSettingsKey = 'manage@sysConfig@page';
const frontendAssetPath = /^\/(?:css|entry|fonts|img|js|static)\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/;

function jsDelivrTestEndpoint(name) {
    return {
        label: `jsDelivr / ${name}`, label_en: `jsDelivr / ${name}`,
        base: `https://${name.toLowerCase()}.jsdelivr.net/npm/`,
    };
}

export function isAssetCdnProvider(value) {
    return typeof value === 'string' && Object.hasOwn(providers, value);
}

function cleanBuild(value) {
    try {
        const build = validateBuildManifest(value);
        return build.packageName === packageName && !build.dirty ? build : null;
    } catch { return null; }
}

function sameBuild(a, b) {
    return a && b && a.packageVersion === b.packageVersion && a.commit === b.commit
        && a.frontendDistSha256 === b.frontendDistSha256;
}

async function localBuild(context) {
    try {
        if (context.data?.readAssetBuild) return cleanBuild(await context.data.readAssetBuild());
        // Use the deployment's own asset binding, never a URL or manifest from the client.
        const response = await context.env.ASSETS.fetch(new URL('/.sanyue-build.json', context.request.url).href);
        if (!response.ok) return null;
        const build = cleanBuild(await response.json());
        // A stale copied manifest must not identify a different Pages deployment.
        if (!context.data?.serverRuntime && context.env.CF_PAGES_COMMIT_SHA
            && context.env.CF_PAGES_COMMIT_SHA !== build?.commit) return null;
        return build;
    } catch { return null; }
}

function assetCdnMode(context) {
    // Wrangler substitutes NODE_ENV at bundle time. Only the local Pages dev launcher supplies
    // the second binding; neither production env vars nor a localhost Host header enable preview.
    return process.env.NODE_ENV === 'development' && !context.data?.serverRuntime
        && context.env.SANYUE_LOCAL_PAGES_DEV === '1' && context.env.ASSET_CDN_DEV_MODE === 'preview'
        ? 'preview' : 'strict';
}

async function officialBuild(context, selector) {
    const externalFetch = context.data?.fetchAssetUpstream ?? fetch;
    const response = await externalFetch(registry + selector, {
        headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(4000),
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
    if (!build || pin.mode !== mode) return null;
    if (pin.mode === 'preview') return build;
    return sameBuild(build, await localBuild(context)) ? build : null;
}

// Called by the authenticated settings route, not by public userConfig. A preview GET must not resolve the tag.
export async function assetCdnAvailability(context, pin, enabling = false) {
    const mode = assetCdnMode(context);
    const active = await activePin(context, pin, mode);
    if (active) return { mode, build: active, enabled: true, available: true };
    if (mode === 'preview' && !enabling) return { mode, enabled: false, available: true };
    const local = mode === 'strict' ? await localBuild(context) : null;
    if (mode === 'strict' && !local) return { mode, enabled: false, available: false };
    try {
        const build = await officialBuild(context, local?.packageVersion ?? 'assets');
        if (build && (mode === 'preview' || sameBuild(local, build))) {
            return { mode, build, enabled: false, available: true };
        }
    } catch { /* The registry can be temporarily unreachable. Never substitute another version. */ }
    return { mode, enabled: false, available: false };
}

export function assetCdnSettings({ mode, enabled, available }, providerId = defaultProvider) {
    const common = { category: '全局设置', category_en: 'Global Settings', fixed: !available };
    const validProvider = isAssetCdnProvider(providerId);
    return [{
        ...common,
        id: 'assetCdn', type: 'boolean', label: '前端资源 CDN', label_en: 'Frontend asset CDN',
        default: false, value: enabled && validProvider,
        tooltip: mode === 'preview' ? '本地预览：开启并保存时锁定最新发布的官方 CDN 资源；页面入口和样式使用当前部署的构建产物。'
            : '仅当本次部署与官方已发布构建完全匹配时可开启；二开、缺少构建清单或无法确认时使用本站资源。',
        tooltip_en: mode === 'preview' ? 'Local preview: enabling and saving pins the latest official release for CDN assets. Pages and styles come from this deployment.'
            : 'Requires a matching official build. Modified, unverified or unidentified deployments use local assets.',
    }, {
        ...common,
        id: 'assetCdnProvider', type: 'select', label: 'CDN 服务商', label_en: 'CDN provider',
        default: defaultProvider, value: validProvider ? providerId : defaultProvider,
        options: Object.entries(providers).map(([value, { label, label_en = label }]) => ({ value, label, label_en })),
        tooltip: '浏览器直连所选 CDN，切换线路不更换已锁定的版本。HTML、CSS 和不支持的文件由本站提供。ZStatic 禁止未备案与违规网站使用。',
        tooltip_en: 'Browsers use only the selected CDN and pinned version. This site serves HTML, CSS and unsupported files. ZStatic prohibits sites without an ICP filing and non-compliant sites.',
    }];
}

// Returning null delegates to the deployment's ordinary static/SPA handler on Pages, Worker and Node.
export async function serveAssetCdn(context) {
    const { request } = context;
    if (!request || (request.method !== 'GET' && request.method !== 'HEAD')) return null;
    const { pathname } = new URL(request.url);
    // HTML needs the site's origin for sessions/API calls; styles contain site-root /fonts URLs.
    if (!frontendAssetPath.test(pathname) || /\.(?:html?|css)(?:\.(?:br|gz))?$/i.test(pathname)) return null;
    try {
        if (!context.env.img_url && !context.env.img_d1) return null;
        const record = await getDatabase(context.env).get(pageSettingsKey);
        if (!record) return null;
        const { assetCdnPin, assetCdnProvider = defaultProvider } = JSON.parse(record);
        if (!isAssetCdnProvider(assetCdnProvider)) return null;
        const provider = providers[assetCdnProvider];
        if (provider.supportedFiles && !provider.supportedFiles.test(pathname)) return null;
        const build = await activePin(context, assetCdnPin, assetCdnMode(context));
        if (!build) return null;
        return new Response(null, { status: 302, headers: {
            Location: `${provider.base}${packageName}@${build.packageVersion}/frontend-dist${pathname}`,
            'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        } });
    } catch { return null; }
}
