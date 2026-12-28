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

// 自定义适配器通过请求上下文声明平台；Pages 使用原生 Functions 入口。
// 覆盖同名环境变量，避免用户配置将 Pages/Workers 误判为 Node。
export async function onRequest(context) {
    const runtime = context.data.serverRuntime;
    context.env.SERVER_RUNTIME = ['node', 'worker', 'edgeone'].includes(runtime) ? runtime : 'pages';
    const configured = context.env.img_url?.get || context.env.img_d1?.prepare;
    // Pages 的根中间件也覆盖前端页面与静态资源。数据库不可用时仍须能加载页面。
    const asset = context.env.SERVER_RUNTIME === 'pages' &&
        !/^\/(api|file|upload|random|dav)(\/|$)/i.test(new URL(context.request.url).pathname);
    if (configured && !asset) {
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
    const injected = !runtime ? await injectAssetCdnHtml(context, response) : response;
    return withProjectHeaders(injected);
}
