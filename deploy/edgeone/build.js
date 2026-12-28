import { randomBytes } from 'node:crypto';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Cron } from 'croner';
import { renderRoutes } from '../common/routes.js';
import project from './edgeone.json' with { type: 'json' };

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
export const outputDirectory = join(here, 'dist');

function maintenanceCron(value) {
    const expression = value?.trim() || '0 2 * * *';
    if (expression.toLowerCase() === 'off') return null;

    const fields = expression.split(/\s+/);
    const cron = fields.join(' ');
    let runs;
    try {
        if (fields.length !== 5 || !fields.every(field => /^[a-z0-9*/,\-]+$/i.test(field))) {
            throw new Error();
        }
        const schedule = new Cron(cron, { mode: '5-part', timezone: 'UTC', paused: true });
        // 从 UTC 当天零点开始检查，避免漏掉当天已经过去的触发时间。
        const start = new Date();
        start.setUTCHours(0, 0, 0, -1);
        runs = schedule.nextRuns(2, start);
    } catch {
        throw new Error('MAINTENANCE_CRON must be off or a valid five-field Cron expression (UTC)');
    }
    if (!runs.length) throw new Error('MAINTENANCE_CRON has no upcoming run');
    // 当前 Makers CLI 在发布前检查最小间隔。提前报错，避免先修改数据库。
    if (runs.length === 2 && runs[1] - runs[0] < 86_400_000) {
        throw new Error('EdgeOne Makers requires MAINTENANCE_CRON runs to be at least 24 hours apart');
    }
    return cron;
}

async function bundle(output, token, entries) {
    const directory = join(output, 'cloud-functions');
    const helper = join(directory, 'runtime.mjs');
    await build({
        absWorkingDir: root,
        entryPoints: [join(here, 'cloud.js')],
        outfile: helper,
        format: 'esm',
        platform: 'browser', // 使用基于 fetch 的 AWS SDK 和 libSQL 客户端。
        target: 'es2022',
        external: ['node:dns/promises'],
        bundle: true,
        loader: { '.sql': 'text' },
        minify: true,
        inject: [join(here, 'cache.js')],
        // 定时请求凭据每次构建重新生成，站点配置由云函数在运行时读取。
        define: { MAINTENANCE_TOKEN: JSON.stringify(token) },
        alias: {
            '@cloudflare/pages-plugin-sentry': './deploy/server/mocks/sentry-plugin.js',
            '@sentry/tracing': './deploy/server/mocks/sentry-tracing.js',
        },
        plugins: [{
            name: 'imgbed-routes',
            setup(builder) {
                builder.onResolve({ filter: /^imgbed:routes$/ }, () => ({ path: 'routes', namespace: 'imgbed' }));
                builder.onLoad({ filter: /.*/, namespace: 'imgbed' }, () => ({
                    // HF Dataset 小文件走普通上传，云函数不提供大文件直传接口。
                    contents: renderRoutes(path => !path.startsWith('/upload/huggingface/')),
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

export async function buildEdgeOne(output, frontend, cronExpression) {
    const cron = maintenanceCron(cronExpression);
    const token = cron ? randomBytes(32).toString('hex') : null;
    // 保留当前部署刚刚生成的 CLI 项目关联。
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
    await bundle(output, token, {
        'api/[[path]]': 'cloud',
        'file/[[path]]': 'cloud',
        'random/index': 'cloud',
        'upload/index': 'cloud',
        'upload/[[path]]': 'cloud',
        'dav/index': 'cloud',
        'dav/[[path]]': 'cloud',
        ...(cron && { maintenance: 'maintenance' }),
    });

    // 定时请求不接受外部任意调用，令牌仅保存在本次部署的私有配置和云函数中。
    const config = {
        ...project,
        schedules: cron ? [{
            name: 'imgbed-maintenance', cron, timezone: 'UTC',
            path: '/maintenance', method: 'POST', payload: { token },
        }] : [],
    };
    await writeFile(join(output, 'edgeone.json'), JSON.stringify(config, null, 2) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await buildEdgeOne(outputDirectory, join(root, 'frontend-dist'), process.env.MAINTENANCE_CRON);
    console.log('EdgeOne deployment ready in deploy/edgeone/dist');
}
