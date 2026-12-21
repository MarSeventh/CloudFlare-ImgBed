import { checkDatabaseConfig } from '../utils/middleware';

const methods = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MOVE, MKCOL';
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Depth, Destination, Overwrite, If, If-Match, If-None-Match, Lock-Token, Timeout, Range',
    'Access-Control-Expose-Headers': 'DAV, Allow, ETag, Last-Modified, Location, Content-Range, WWW-Authenticate',
    'Access-Control-Max-Age': '86400',
};

async function cors(context) {
    let response;
    try {
        // 浏览器预检不携带 Basic 凭据，实际读写请求仍由路由鉴权。
        response = context.request.method === 'OPTIONS'
            ? new Response(null, { status: 204, headers: { Allow: methods, DAV: '1', 'MS-Author-Via': 'DAV' } })
            : await context.next();
    } catch (error) {
        console.error('WebDAV request failed:', error);
        response = new Response('Internal server error', { status: 500 });
    }

    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(corsHeaders)) {
        headers.set(name, value);
    }
    return new Response(context.request.method === 'HEAD' ? null : response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

export const onRequest = [cors, checkDatabaseConfig];
