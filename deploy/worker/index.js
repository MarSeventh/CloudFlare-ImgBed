import { routes } from './routes.js';
import { dispatch } from '../common/dispatch.js';
import { maybeServeFromCache } from './workerCache.js';
import { injectAssetCdnHtml } from '../../functions/utils/assetCdn.js';
import { withProjectHeaders } from '../../functions/utils/projectHeaders.js';
import { runMaintenanceJob } from '../../functions/utils/maintenanceService.js';
import { needsBlockingCheck } from '../../database/migrate.js';

export default {
    async fetch(request, env, ctx) {
        const waitUntil = ctx.waitUntil.bind(ctx);
        const data = { serverRuntime: 'worker' };
        // 首次阻塞检查前不能让 Worker 缓存绕过根中间件。
        const serveCached = needsBlockingCheck(env) ? undefined :
            (run, isServable) => maybeServeFromCache(request, ctx, run, isServable);
        const response = await dispatch(routes, request, env, data, waitUntil, serveCached);
        if (response) return withProjectHeaders(response);
        if (!env.ASSETS) return withProjectHeaders(new Response('Not Found', { status: 404 }));

        const asset = await env.ASSETS.fetch(request);
        const injected = await injectAssetCdnHtml({ request, env, waitUntil, data }, asset);
        return withProjectHeaders(injected);
    },

    // 使用同一个 Cron Trigger 清理到期文件并维护 KV 索引。
    async scheduled(controller, env, ctx) {
        ctx.waitUntil(runMaintenanceJob(env, 'worker').then(result => {
            console.log(`Scheduled maintenance: ${JSON.stringify(result)}`);
        }));
    },
};
