function matchRoute(routes, pathname) {
    for (const route of routes) {
        if (route.catchAll) {
            if (pathname.startsWith(route.path)) {
                const rest = pathname.slice(route.path.length);
                const pathParam = rest.split('/').filter(Boolean);
                return { route, params: { path: pathParam } };
            }
        } else {
            if (pathname === route.path || pathname === route.path + '/') {
                return { route, params: {} };
            }
        }
    }
    return null;
}


// ==================== 中间件链执行 ====================

function collectMiddlewares(middlewareModules) {
    const handlers = [];
    for (const mod of middlewareModules) {
        if (mod.onRequest) {
            if (Array.isArray(mod.onRequest)) {
                handlers.push(...mod.onRequest);
            } else {
                handlers.push(mod.onRequest);
            }
        }
    }
    return handlers;
}

function createNextRequest(input, init, baseRequest) {
    if (input instanceof Request) {
        return init ? new Request(input, init) : input;
    }

    const url = new URL(input, baseRequest.url).toString();
    return new Request(url, init);
}

async function executeChain(middlewares, handler, context) {
    const chain = [...middlewares, handler];
    let index = 0;
    context.next = async function (input, init) {
        if (input !== undefined) {
            context.request = createNextRequest(input, init, context.request);
        }

        if (index < chain.length) {
            return await chain[index++](context);
        }
        return new Response('Not Found', { status: 404 });
    };
    return await context.next();
}

// Worker 和 EdgeOne 共用 Pages 的请求约定，缓存策略由入口按需提供。
export function dispatch(routes, request, env, data, waitUntil, serveCached) {
    const matched = matchRoute(routes, new URL(request.url).pathname);
    if (!matched) return null;

    const { route, params } = matched;
    const mod = route.module;

    const method = request.method.toUpperCase();
    const methodHandlerName = 'onRequest' + method.charAt(0) + method.slice(1).toLowerCase();

    let handler = null;
    if (typeof mod[methodHandlerName] === 'function') {
        handler = mod[methodHandlerName];
    } else if (mod.onRequest) {
        handler = typeof mod.onRequest === 'function'
            ? mod.onRequest
            : mod.onRequest[mod.onRequest.length - 1];
    }

    if (!handler) {
        return new Response('Method Not Allowed', { status: 405 });
    }

    const middlewares = collectMiddlewares(route.middlewares);

    if (Array.isArray(mod.onRequest) && mod.onRequest.length > 1 &&
        handler === mod.onRequest[mod.onRequest.length - 1]) {
        middlewares.push(...mod.onRequest.slice(0, -1));
    }

    const context = {
        request,
        env,
        params,
        functionPath: route.path.endsWith('/') && route.path !== '/'
            ? route.path.slice(0, -1)
            : route.path,
        waitUntil,
        passThroughOnException: () => {},
        next: null,
        data,
    };

    const run = () => executeChain(middlewares, handler, context);
    if (!serveCached) return run();
    const isServable = typeof mod.isCachedResponseServable === 'function'
        ? () => mod.isCachedResponseServable(context)
        : null;
    return serveCached(run, isServable);
}
