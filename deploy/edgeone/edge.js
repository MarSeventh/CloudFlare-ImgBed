import { routes } from 'imgbed:routes';
import { handleRequest } from './runtime.js';

export async function edge(event) {
    const response = await handleRequest(event, routes);
    // EdgeOne 在出口将无正文的 HEAD 响应长度改成 0，额外保留上游给出的长度。
    const length = response.headers.get('Content-Length');
    if (event.request.method === 'HEAD' && response.status === 200 && length) {
        response.headers.set('X-File-Size', length);
        response.headers.append('Access-Control-Expose-Headers', 'X-File-Size');
    }
    return response;
}
