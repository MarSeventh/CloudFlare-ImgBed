// 这里只描述运行环境的限制。数据库的单批读写上限由对应适配器提供。
const edge = Object.freeze({
    fileConcurrency: 3,
    fileRequestBudget: 45,
    inlineBatchSize: 0,
    duplicateScan: false,
    signedRangeRequests: true,
    cleanupOnRequest: false,
    handlesStaticAssets: false,
});
const pages = Object.freeze({ ...edge, cleanupOnRequest: true, handlesStaticAssets: true });
const server = Object.freeze({
    fileConcurrency: 6,
    fileRequestBudget: Infinity,
    inlineBatchSize: 100,
    duplicateScan: true,
    signedRangeRequests: false,
    cleanupOnRequest: false,
    handlesStaticAssets: false,
});

const runtimes = new Map([
    ['pages', pages],
    ['worker', edge],
    ['edgeone', edge],
    ['node', server],
]);

// 自定义入口通过请求上下文声明平台，原生 Pages 没有这个字段。忽略用户配置的同名变量。
export function requestRuntime(data) {
    return runtimes.has(data.serverRuntime) ? data.serverRuntime : 'pages';
}

export function runtimeCapabilities(env) {
    return runtimes.get(env.SERVER_RUNTIME) ?? edge;
}
