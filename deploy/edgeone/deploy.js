import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildEdgeOne } from './build.js';
import { configKeys, deploymentConfig } from './config.js';
import { prepareDatabase } from '../common/schema.js';
import { createRemoteD1 } from '../common/remoteD1.js';

const project = process.argv[2] || process.env.EDGEONE_PROJECT_NAME;
if (!project || !/^[a-zA-Z0-9-]+$/.test(project)) {
    throw new Error('Provide the existing EdgeOne Makers project name');
}

const config = deploymentConfig(process.env);
const database = createRemoteD1(config);
const cliEnv = { ...process.env, EDGEONE_CLS_DISABLE: '1' };
for (const key of [...configKeys, 'EDGEONE_API_TOKEN']) delete cliEnv[key];

function makers(directory, args) {
    const token = process.env.EDGEONE_API_TOKEN;
    // 使用当前 npm 的 CLI，Windows 下也无需拼接 shell 命令。避免异常中包含令牌。
    const result = spawnSync(process.execPath, [
        process.env.npm_execpath, 'exec', '--yes', '--logs-max=0', '--prefix', directory,
        '--package=edgeone@1.7.15', '--', 'edgeone', 'makers', ...args,
        ...(token ? ['--token', token] : []),
    ], {
        cwd: directory,
        env: cliEnv,
        stdio: 'inherit',
    });
    if (result.status !== 0) throw new Error(`EdgeOne Makers ${args[0]} failed`);
}

// 带有服务端配置的函数包仅在本次部署的临时目录中生成。
await mkdir('data', { recursive: true });
const directory = await mkdtemp(resolve('data/edgeone-deploy-'));
try {
    await buildEdgeOne(directory, 'frontend-dist', config, process.env.MAINTENANCE_CRON);
    makers(directory, ['link', '--mode', 'link_existing', '--skip-env-sync', '--name', project]);
    const linked = JSON.parse(await readFile(join(directory, '.edgeone/project.json'), 'utf8'));
    if (!linked.ProjectId || linked.Name !== project) throw new Error('Makers project mismatch');

    const changes = await prepareDatabase(database);
    console.log(`Database ready. Applied ${changes} schema changes.`);

    makers(directory, ['deploy', '--env', 'production', '--name', project, '--skip-ai-gateway-sync']);
} finally {
    await rm(directory, { recursive: true, force: true });
}
