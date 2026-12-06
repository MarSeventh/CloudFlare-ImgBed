import { serveAssetCdn } from './utils/assetCdn.js';
import { withProjectHeaders } from './utils/projectHeaders.js';

// 自定义适配器通过请求上下文声明平台；Pages 使用原生 Functions 入口。
// 覆盖同名环境变量，避免用户配置将 Pages/Workers 误判为 Node。
export async function onRequest(context) {
    const runtime = context.data.serverRuntime;
    context.env.SERVER_RUNTIME = runtime === 'node' || runtime === 'worker' ? runtime : 'pages';
    const asset = !runtime ? await serveAssetCdn(context) : null;
    return withProjectHeaders(asset ?? await context.next());
}
