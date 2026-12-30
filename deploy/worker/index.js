import { routes } from './routes.js';
import { dispatch } from '../common/dispatch.js';
import { maybeServeFromCache, applyWorkerCachePolicy, purgeWorkerFiles } from './workerCache.js';
import { injectAssetCdnHtml } from '../../functions/utils/assetCdn.js';
import { withProjectHeaders } from '../../functions/utils/projectHeaders.js';
import { runMaintenanceJob } from '../../functions/utils/maintenanceService.js';
import { needsBlockingCheck } from '../../database/migrate.js';

export default {
    async fetch(request, env, ctx) {
        const waitUntil = ctx.waitUntil.bind(ctx);
        const useWorkerCache = env.WORKERS_CACHE_ENABLED !== 'false';
        const data = { serverRuntime: 'worker' };
        // 仅把当前请求的清理能力交给业务代码，不能把 ctx 留在跨请求复用的 env 上。
        if (useWorkerCache && typeof ctx.cache?.purge === 'function') {
            env = { ...env, purgeFileCache: ids => purgeWorkerFiles(ctx.cache, ids) };
        }
        // 首次阻塞检查前不能让 Worker 缓存绕过根中间件。
        const serveCached = useWorkerCache || needsBlockingCheck(env) ? undefined :
            (run, isServable) => maybeServeFromCache(request, ctx, run, isServable, data);
        const response = await dispatch(routes, request, env, data, waitUntil, serveCached);
        if (response) {
            const result = withProjectHeaders(response);
            if (useWorkerCache) {
                await applyWorkerCachePolicy(request, result, data.file, env.purgeFileCache);
            }
            return result;
        }
        if (!env.ASSETS) return withProjectHeaders(new Response('Not Found', {
            status: 404, headers: { 'Cache-Control': 'no-store' },
        }));

        const asset = await env.ASSETS.fetch(request);
        const injected = await injectAssetCdnHtml({ request, env, waitUntil, data }, asset);
        const result = withProjectHeaders(injected);
        if (useWorkerCache) result.headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
        return result;
    },

    // 使用同一个 Cron Trigger 清理到期文件并维护 KV 索引。
    async scheduled(controller, env, ctx) {
        ctx.waitUntil(runMaintenanceJob(env, 'worker').then(result => {
            console.log(`Scheduled maintenance: ${JSON.stringify(result)}`);
        }));
    },
};
