import { randomBytes } from 'node:crypto';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { renderRoutes } from '../common/routes.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');

function atEdge(path) {
    return path.startsWith('/file/') || path === '/random';
}

async function bundle(output, token, target, entries) {
    const edge = target === 'edge';
    const directory = join(output, target + '-functions');
    const helper = join(directory, 'runtime.mjs');
    await build({
        absWorkingDir: root,
        entryPoints: [join(here, target + '.js')],
        outfile: helper,
        format: 'esm',
        platform: 'browser', // 两端统一使用基于 fetch 的 AWS SDK 和 libSQL 客户端。
        target: 'es2022',
        external: edge ? [] : ['node:dns/promises'],
        bundle: true,
        minify: true,
        inject: [join(here, 'cache.js')],
        define: edge ? {} : { MAINTENANCE_TOKEN: JSON.stringify(token) },
        alias: {
            '@cloudflare/pages-plugin-sentry': './deploy/server/mocks/sentry-plugin.js',
            '@sentry/tracing': './deploy/server/mocks/sentry-tracing.js',
        },
        plugins: [{
            name: 'imgbed-routes',
            setup(builder) {
                builder.onResolve({ filter: /^imgbed:routes$/ }, () => ({ path: 'routes', namespace: 'imgbed' }));
                builder.onLoad({ filter: /.*/, namespace: 'imgbed' }, () => ({
                    contents: renderRoutes(path => atEdge(path) === edge),
                    resolveDir: here,
                }));
            },
        }],
    });
    for (const [path, handler] of Object.entries(entries)) {
        const file = join(directory, path + '.js');
        await mkdir(dirname(file), { recursive: true });
        let source = relative(dirname(file), helper).replaceAll('\\', '/');
        if (!source.startsWith('.')) source = './' + source;
        const entry = `import { ${handler} } from '${source}';
export function onRequest(context) { return ${handler}(context); }
`;
        await writeFile(file, entry);
    }
}

export async function buildEdgeOne(output, frontend) {
    const token = randomBytes(32).toString('hex');
    // 只替换生成的目录，保留 CLI 的项目关联和本地环境配置。
    for (const dir of ['public', 'cloud-functions', 'edge-functions']) {
        await rm(join(output, dir), { recursive: true, force: true });
    }
    await cp(resolve(frontend), join(output, 'public'), {
        recursive: true,
        filter: path => {
            const name = basename(path);
            return !name.startsWith('.') && name !== '_headers' && !name.endsWith('.gz') && !name.endsWith('.map');
        },
    });
    await bundle(output, token, 'cloud', {
        'api/[[path]]': 'cloud',
        'upload/index': 'cloud',
        'upload/[[path]]': 'cloud',
        'dav/index': 'cloud',
        'dav/[[path]]': 'cloud',
        'maintenance': 'maintenance',
    });
    await bundle(output, token, 'edge', { 'file/[[path]]': 'edge', 'random/index': 'edge' });

    // 定时请求不接受外部任意调用，令牌仅保存在本次部署的私有配置和云函数中。
    const config = {
        outputDirectory: 'public',
        rewrites: [{ source: '/*', destination: '/index.html' }],
        headers: [{ source: '/*', headers: [
            { key: 'X-Project', value: 'CloudFlare-ImgBed' },
            { key: 'X-Powered-By', value: 'SanyueQi' },
        ] }],
        cloudFunctions: { maxDuration: 120 },
        schedules: [{
            name: 'imgbed-maintenance', cron: '0 2 * * *', timezone: 'UTC',
            path: '/maintenance', method: 'POST', payload: { token },
        }],
    };
    await writeFile(join(output, 'edgeone.json'), JSON.stringify(config, null, 2) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await buildEdgeOne(join(root, 'data/edgeone'), join(root, 'frontend-dist'));
    console.log('EdgeOne deployment ready in data/edgeone');
}
