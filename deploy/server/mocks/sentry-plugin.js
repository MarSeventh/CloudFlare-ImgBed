/**
 * Mock for @cloudflare/pages-plugin-sentry
 * Docker 模式下不使用 Sentry，提供空实现
 */
export default function sentryPlugin(config) {
    return function(context) {
        if (!context.data) context.data = {};
        // 自定义运行时没有 Cloudflare request.cf，跳过 telemetryData。
        if (!context.request.cf) context.data.telemetry = false;
        context.data.sentry = {
            setTag: () => {},
            setContext: () => {},
            startTransaction: () => ({
                startChild: () => ({ finish: () => {} }),
                finish: () => {}
            })
        };
        return context.next();
    };
}
