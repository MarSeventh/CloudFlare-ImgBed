import { injectAssetCdnHtml } from './utils/assetCdn.js';
import { withProjectHeaders } from './utils/projectHeaders.js';

// 自定义适配器通过请求上下文声明平台；Pages 使用原生 Functions 入口。
// 覆盖同名环境变量，避免用户配置将 Pages/Workers 误判为 Node。
export async function onRequest(context) {
    const runtime = context.data.serverRuntime;
    context.env.SERVER_RUNTIME = ['node', 'worker', 'edgeone'].includes(runtime) ? runtime : 'pages';
    const response = await context.next();
    const injected = !runtime ? await injectAssetCdnHtml(context, response) : response;
    return withProjectHeaders(injected);
}
