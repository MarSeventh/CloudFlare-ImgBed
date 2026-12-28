import { routes } from 'imgbed:routes';
import { handleRequest } from './runtime.js';

const edgeRoutes = routes.map(route => route.path === '/file/' ? { ...route, path: '/file-stream/' } : route);

export function edge(event) {
    return handleRequest(event, edgeRoutes);
}
