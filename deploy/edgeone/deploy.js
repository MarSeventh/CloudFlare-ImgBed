import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { buildEdgeOne } from './build.js';
import { prepareDatabase } from './schema.js';
import { createRemoteD1 } from '../common/remoteD1.js';

const project = process.argv[2] || process.env.EDGEONE_PROJECT_NAME;
if (!project || !/^[a-zA-Z0-9-]+$/.test(project)) {
    throw new Error('Provide the existing EdgeOne Makers project name');
}

function makers(directory, args) {
    const token = process.env.EDGEONE_API_TOKEN;
    // 使用当前 npm 的 CLI，Windows 下也无需拼接 shell 命令。避免异常中包含令牌。
    const result = spawnSync(process.execPath, [
        process.env.npm_execpath, 'exec', '--yes', '--logs-max=0', '--prefix', directory,
        '--package=edgeone@1.7.15', '--', 'edgeone', 'makers', ...args,
        ...(token ? ['--token', token] : []),
    ], {
        cwd: directory,
        env: { ...process.env, EDGEONE_CLS_DISABLE: '1' },
        stdio: args[0] === 'env' ? 'ignore' : 'inherit',
    });
    if (result.status !== 0) throw new Error(`EdgeOne Makers ${args[0]} failed`);
}

// CLI 会合并本地 .env 并生成带密钥的函数包。每次使用独立目录，避免沿用旧变量或项目关联。
await mkdir('data', { recursive: true });
const directory = await mkdtemp(resolve('data/edgeone-deploy-'));
try {
    await buildEdgeOne(directory, 'frontend-dist');
    makers(directory, ['link', '--mode', 'link_existing', '--skip-env-sync', '--name', project]);
    const linked = JSON.parse(await readFile(join(directory, '.edgeone/project.json'), 'utf8'));
    if (!linked.ProjectId || linked.Name !== project) throw new Error('Makers project mismatch');

    makers(directory, ['env', 'pull', '--environment', 'production', '--file', '.env']);
    const env = parseEnv(await readFile(join(directory, '.env'), 'utf8'));
    const changes = await prepareDatabase(createRemoteD1(env));
    console.log(`Database ready. Applied ${changes} schema changes.`);

    makers(directory, ['deploy', '--env', 'production', '--name', project, '--skip-ai-gateway-sync']);
} finally {
    await rm(directory, { recursive: true, force: true });
}
