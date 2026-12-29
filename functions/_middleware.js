import { requestRuntime, runtimeCapabilities } from '../deploy/common/runtime.js';
import { injectAssetCdnHtml } from './utils/assetCdn.js';
import { withProjectHeaders } from './utils/projectHeaders.js';
import { prepareRuntimeDatabase } from '../database/migrate.js';
import { migrationUnavailable } from './utils/migrationResponse.js';
import { databaseFailure } from './utils/database/errors.js';

// 登录和升级状态必须可用，管理员才能在业务暂停时恢复迁移。保留管理路由本身的鉴权。
function canAccessDuringMigration(context, progress) {
    const url = new URL(context.request.url);
    const path = url.pathname.replace(/\/$/, '');
    if (['/api/userConfig', '/api/auth/adminLogin', '/api/auth/sessionCheck', '/api/auth/logout'].includes(path)) return true;
    if (path === '/api/manage/list' && ['info', 'database-status', 'database-retry'].includes(url.searchParams.get('action'))) {
        context.data.blockingMigration = progress;
        return true;
    }
    return false;
}

export async function onRequest(context) {
    context.env.SERVER_RUNTIME = requestRuntime(context.data);
    const { handlesStaticAssets } = runtimeCapabilities(context.env);
    // Pages 的根中间件也覆盖前端页面与静态资源。数据库不可用时仍须能加载页面。
    const asset = handlesStaticAssets &&
        !/^\/(api|file|upload|random|dav)(\/|$)/i.test(new URL(context.request.url).pathname);
    if (!asset) {
        let pending;
        try {
            pending = await prepareRuntimeDatabase(context.env);
        } catch (error) {
            const code = databaseFailure(error, 'DATABASE_UNAVAILABLE');
            console.error('Database initialization failed:', code, error.message);
            return withProjectHeaders(Response.json({
                success: false, error: 'Database unavailable', code, retryable: false,
            }, { status: 503, headers: { 'Cache-Control': 'no-store' } }));
        }
        if (pending && !canAccessDuringMigration(context, pending)) {
            return withProjectHeaders(migrationUnavailable(pending));
        }
    }
    const response = await context.next();
    const injected = handlesStaticAssets ? await injectAssetCdnHtml(context, response) : response;
    return withProjectHeaders(injected);
}
