import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Makers } from '@edgeone/makers-sdk';
import { buildEdgeOne, outputDirectory } from './build.js';
import { configKeys, productionSettings, projectConfig, readProductionSettings } from './config.js';
import { prepareDatabase } from '../common/schema.js';
import { createRemoteD1 } from '../common/remoteD1.js';

// Makers build 会把进程环境写入云函数，打包时只传递运行 npm 和 CLI 所需的系统变量。
function makers(args, capture = false) {
    const building = args[0] === 'build' || args[0] === 'generate-routes';
    const token = !building && process.env.EDGEONE_API_TOKEN;
    const env = {};
    if (building) {
        const systemKeys = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP',
            'SystemRoot', 'ComSpec', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
        for (const key of systemKeys) {
            if (process.env[key]) env[key] = process.env[key];
        }
    } else {
        Object.assign(env, process.env);
        for (const key of configKeys) delete env[key];
    }
    env.EDGEONE_CLS_DISABLE = '1';
    const result = spawnSync(process.execPath, [
        process.env.npm_execpath, 'exec', '--yes', '--prefer-offline', '--logs-max=0', '--prefix', outputDirectory,
        '--package=edgeone@1.7.15', '--', 'edgeone', 'makers', ...args,
        ...(token ? ['--token', token] : []),
    ], {
        cwd: outputDirectory, env, encoding: 'utf8',
        stdio: capture ? 'pipe' : 'inherit',
    });
    if (result.status !== 0) throw new Error(`EdgeOne Makers ${args[0]} failed`);
    return result.stdout;
}

// 本地 CLI 登录后可复用已有配置。非交互模式的 env ls 会输出明文，只在内存中读取。
export function cliSettings(output) {
    return output.match(/^IMGBED_CONFIG=(.*) \(Environments: [^,\r\n]+\)$/m)?.[1];
}

// 同名变量若同时用于预览和生产，直接覆盖会把生产密钥带入预览环境。
export async function getProductionVariable(projects, projectId) {
    const records = await projects.DescribeProjectEnvs({ projectId, env: 'Production' });
    const record = records.find(item => item.key === 'IMGBED_CONFIG');
    if (record && (record.env?.length !== 1 || record.env[0] !== 'Production')) {
        throw new Error('IMGBED_CONFIG must be scoped to Production only');
    }
    return record;
}

export async function syncProductionVariable(projects, projectId, record, value) {
    if (record?.value === value) return;
    await projects.ModifyProjectEnvs({
        projectId,
        envVars: [{ key: 'IMGBED_CONFIG', value, env: ['Production'], id: record?.id }],
    });
    const saved = await getProductionVariable(projects, projectId);
    if (saved?.value !== value) throw new Error('Makers configuration verification failed');
}

async function deploy() {
    const { name, area } = projectConfig(process.env, process.argv[2]);
    const supplied = productionSettings(process.env);
    const token = process.env.EDGEONE_API_TOKEN;
    if (supplied && !token) throw new Error('Set EDGEONE_API_TOKEN to sync production settings');
    // 每次重新关联目标项目，避免沿用上一次部署的项目、路由或 .env。
    await rm(outputDirectory, { recursive: true, force: true });
    await mkdir(outputDirectory, { recursive: true });
    makers(['link', '--mode', supplied ? 'auto' : 'link_existing', '--skip-env-sync', '--name', name, '--area', area]);
    const linked = JSON.parse(await readFile(join(outputDirectory, '.edgeone/project.json'), 'utf8'));
    if (!linked.ProjectId || linked.Name !== name) throw new Error('Makers project mismatch');

    const projects = token ? new Makers({ token }).projects : null;
    const current = projects
        ? await getProductionVariable(projects, linked.ProjectId)
        : { value: cliSettings(makers(['env', 'ls', '--environment', 'production'], true)) };
    const config = readProductionSettings(supplied ?? current?.value);
    const database = createRemoteD1(config);
    await buildEdgeOne(outputDirectory, 'frontend-dist', config.MAINTENANCE_CRON);
    // 与 CLI 自动构建使用同一参数，避免 npm 添加的本机路径进入云函数。
    makers(['build', '--ENV_STR={}']);
    makers(['generate-routes']);

    const changes = await prepareDatabase(database);
    console.log(`Database ready. Applied ${changes} schema changes.`);
    if (supplied) await syncProductionVariable(projects, linked.ProjectId, current, supplied);
    // 指定预构建目录，跳过 CLI 自动拉取 .env 并重新打包的流程。
    makers(['deploy', join(outputDirectory, '.edgeone'), '--env', 'production', '--name', name, '--skip-ai-gateway-sync']);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await deploy();
}
