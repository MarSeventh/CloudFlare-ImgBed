import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { getDatabase } from '../../functions/utils/databaseAdapter.js';
import { d1Response } from '../helpers/database.js';
import { powerShellForm } from '../helpers/powerShellForm.mjs';
import { createRemoteD1 } from '../../deploy/common/remoteD1.js';
import { deploymentConfig, productionSettings, projectConfig, readProductionSettings } from '../../deploy/edgeone/config.js';
import { cliSettings, getProductionVariable, syncProductionVariable } from '../../deploy/edgeone/deploy.js';
import { prepareDatabase } from '../../deploy/common/schema.js';
import { SqliteD1 } from '../../deploy/server/sqliteD1.js';
import { buildEdgeOne } from '../../deploy/edgeone/build.js';

const env = {
    CF_ACCOUNT_ID: 'account', CF_D1_DATABASE_ID: 'database', CF_API_TOKEN: 'test-token',
    BASIC_USER: 'user', BASIC_PASS: 'pass', AUTH_CODE: 'test-code',
    S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test-secret', S3_ENDPOINT: 'https://storage.test',
    S3_REGION: 'us-east-1', S3_PATH_STYLE: 'true', S3_BUCKET_NAME: 'test',
};
const turso = { TURSO_DATABASE_URL: 'libsql://db.test', TURSO_AUTH_TOKEN: 'test-token' };
assert.throws(() => createRemoteD1({ ...turso, ...env }), /DB_PROVIDER/);
assert.throws(() => createRemoteD1({ ...env, DB_PROVIDER: 'turso' }), /TURSO_DATABASE_URL/);
assert.throws(() => createRemoteD1({ ...env, CF_API_TOKEN: '' }), /CF_API_TOKEN/);

// GitHub Actions supplies empty strings for unset secrets.
assert.deepEqual(projectConfig({ EDGEONE_PROJECT_NAME: '', EDGEONE_AREA: '' }),
    { name: 'cloudflare-imgbed', area: 'global' });
assert.deepEqual(projectConfig({ EDGEONE_PROJECT_NAME: 'my-images', EDGEONE_AREA: 'overseas' }),
    { name: 'my-images', area: 'overseas' });
assert.deepEqual(projectConfig({ EDGEONE_PROJECT_NAME: 'my-images', EDGEONE_AREA: 'chinese-mainland' }, 'other'),
    { name: 'other', area: 'chinese-mainland' });
assert.throws(() => projectConfig({ EDGEONE_PROJECT_NAME: '--help' }), /EDGEONE_PROJECT_NAME/);
assert.throws(() => projectConfig({ EDGEONE_AREA: 'china' }), /EDGEONE_AREA/);

// Only the selected database and site variables belong in the production environment.
assert.deepEqual(deploymentConfig({ ...turso, EDGEONE_VARS: '', CF_D1_DATABASE_ID: '' }),
    { ...turso, DB_PROVIDER: 'turso' });
assert.deepEqual(deploymentConfig({ CF_ACCOUNT_ID: 'account', CF_D1_DATABASE_ID: 'database', CF_API_TOKEN: 'token' }),
    { CF_ACCOUNT_ID: 'account', CF_D1_DATABASE_ID: 'database', CF_API_TOKEN: 'token', DB_PROVIDER: 'd1' });
assert.throws(() => deploymentConfig({ ...turso, EDGEONE_VARS: '{"MAINTENANCE_CRON":"off"}' }), /separately/);
assert.throws(() => deploymentConfig({}), /Turso or D1/);
assert.throws(() => deploymentConfig({ ...env, ...turso }), /DB_PROVIDER/);
assert.throws(() => deploymentConfig({ ...env, CF_API_TOKEN: '' }), /CF_API_TOKEN/);
assert.throws(() => deploymentConfig({ ...turso, TURSO_AUTH_TOKEN: ' ' }), /TURSO_AUTH_TOKEN/);
assert.throws(() => deploymentConfig({ ...turso, DB_PROVIDER: 'sqlite' }), /DB_PROVIDER/);
for (const json of ['{private-value', 'null', '[]', '{"img_d1":1}', '{"__proto__":"x"}',
    '{"EDGEONE_API_TOKEN":"private-value"}', '{"EDGEONE_AREA":"overseas"}', '{"CF_API_TOKEN":"private-value"}',
    '{"BAD":{"type":"other","value":"private-value"}}']) {
    assert.throws(() => deploymentConfig({ ...turso, EDGEONE_VARS: json }),
        error => error.message.includes('EDGEONE_VARS') && !error.message.includes('private-value'));
}
const { CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_API_TOKEN, ...site } = env;
const secrets = {
    CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_API_TOKEN,
    MAINTENANCE_CRON: 'off',
    EDGEONE_API_TOKEN: 'never-ship-this-token', EDGEONE_PROJECT_NAME: 'deployment-only-project', EDGEONE_AREA: 'overseas',
    TURSO_DATABASE_URL: turso.TURSO_DATABASE_URL, TURSO_AUTH_TOKEN: 'unused-provider-token',
    DB_PROVIDER: 'd1', OTHER_SECRET: 'unrelated-runner-secret',
    EDGEONE_VARS: JSON.stringify({
        ...site, S3_PATH_STYLE: true, AUTH_CODE: { value: site.AUTH_CODE, type: 'secret' },
    }),
};
const deployment = deploymentConfig(secrets);
assert.deepEqual(deployment, { ...env, DB_PROVIDER: 'd1' });
const value = productionSettings(secrets);
const runtime = { IMGBED_CONFIG: value };
assert.deepEqual(readProductionSettings(value), { ...deployment, MAINTENANCE_CRON: 'off' });
assert.equal(productionSettings({ EDGEONE_VARS: '', TURSO_AUTH_TOKEN: '' }), null);
assert.throws(() => readProductionSettings(undefined), /Missing IMGBED_CONFIG/);
assert.throws(() => productionSettings({ TURSO_DATABASE_URL: 'libsql://db.test' }), /TURSO_AUTH_TOKEN/);
assert.throws(() => readProductionSettings('{sensitive'), error => !error.message.includes('sensitive'));
assert.equal(cliSettings(`OTHER=ignored (Environments: Production)\nIMGBED_CONFIG=${value} (Environments: Production)\r\n`), value);
assert.equal(cliSettings(`IMGBED_CONFIG=${value} (Environments: Production, Preview)`), undefined);

let savedVariable;
let writes = 0;
const projects = {
    async DescribeProjectEnvs(input) {
        assert.deepEqual(input, { projectId: 'test', env: 'Production' });
        return savedVariable ? [savedVariable] : [];
    },
    async ModifyProjectEnvs({ projectId, envVars }) {
        assert.equal(projectId, 'test');
        assert.equal(envVars.length, 1);
        assert.deepEqual(envVars[0].env, ['Production']);
        assert.equal(envVars[0].id, savedVariable?.id);
        savedVariable = { ...envVars[0], id: 17 };
        writes++;
    },
};
await syncProductionVariable(projects, 'test', undefined, value);
await syncProductionVariable(projects, 'test', savedVariable, value);
assert.equal(writes, 1);
await syncProductionVariable(projects, 'test', savedVariable, productionSettings(turso));
assert.ok(!savedVariable.value.includes('CF_API_TOKEN'));
savedVariable.env.push('Preview');
await assert.rejects(getProductionVariable(projects, 'test'), /Production only/);
await assert.rejects(syncProductionVariable({ ...projects, DescribeProjectEnvs: async () => [] },
    'test', savedVariable, value), /verification failed/);

// Exercise the actual libSQL HTTP client, including the conversion of typed rows.
const libsql = createRemoteD1({ ...env, ...turso, DB_PROVIDER: 'turso' }, async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, 'https://db.test/v2/pipeline');
    assert.equal(request.headers.get('authorization'), 'Bearer test-token');
    const { requests } = await request.json();
    assert.deepEqual(requests[0].stmt.args, [{ type: 'text', value: 'photos/a.jpg' }]);
    const result = {
        cols: [{ name: 'id' }, { name: 'timestamp' }],
        rows: [[{ type: 'text', value: 'photos/a.jpg' }, { type: 'integer', value: '123' }]],
        affected_row_count: 0, last_insert_rowid: null,
    };
    return Response.json({ baton: null, results: [
        { type: 'ok', response: { type: 'execute', result } },
        { type: 'ok', response: { type: 'close' } },
    ] });
});
const statement = libsql.prepare('SELECT id, timestamp FROM files WHERE id = ?').bind('photos/a.jpg');
assert.deepEqual(await statement.first(), { id: 'photos/a.jpg', timestamp: 123 });

const sqlite = new SqliteD1(':memory:');
const db = getDatabase({ img_d1: sqlite });
const output = await mkdtemp(join(tmpdir(), 'imgbed-edgeone-'));
const originalFetch = globalThis.fetch;
let stored;
let omitLength = false;
let cloudHandler;
let queries = 0;
let unavailable = false;

async function remoteFetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === 'api.cloudflare.com') {
        queries++;
        assert.equal(url.pathname, '/client/v4/accounts/account/d1/database/database/query');
        assert.equal(request.headers.get('authorization'), 'Bearer test-token');
        if (unavailable) return new Response('private error', { status: 429 });
        return d1Response(sqlite, await request.json());
    }

    if (url.hostname === 'img.test' && (url.pathname.startsWith('/file/') || url.pathname === '/upload')) {
        return cloudHandler({ request, env: runtime, clientIp: '192.0.2.1' });
    }
    assert.equal(url.hostname, 'storage.test');
    if (request.method === 'PUT') {
        stored = new Uint8Array(await request.arrayBuffer());
        return new Response(null, { headers: { ETag: '"sample"' } });
    }
    if (request.headers.get('Range') === 'bytes=0-15') {
        return new Response(stored.slice(0, 16), {
            status: 206, headers: { 'Content-Range': 'bytes 0-15/' + stored.length, 'Content-Length': '16' },
        });
    }
    return new Response(request.method === 'HEAD' ? null : stored, {
        headers: omitLength ? {} : { 'Content-Length': String(stored.length) },
    });
}

async function verify() {
    await writeFile(join(output, 'package.json'), '{"type":"module"}');
    const standalone = join(output, 'standalone');
    const manifest = join(standalone, 'edgeone.json');
    const readSchedules = async () => JSON.parse(await readFile(manifest, 'utf8')).schedules;
    await buildEdgeOne(standalone, 'frontend-dist', '   ');
    const [initial] = await readSchedules();
    assert.equal(initial.cron, '0 2 * * *');
    assert.equal(initial.timezone, 'UTC');
    assert.equal(initial.path, '/maintenance');
    assert.equal(initial.method, 'POST');
    const standaloneApi = await import(pathToFileURL(join(standalone, 'cloud-functions/api/[[path]].js')));
    assert.equal((await call(standaloneApi.onRequest, '/api/userConfig', {}, {})).status, 503);
    assert.equal((await call(standaloneApi.onRequest, '/api/userConfig', {}, deployment)).status, 200);

    for (const invalid of ['bad', '0 2 * * * *', '65 2 * * *', '0 2 31 2 *', '*/30 * * * *', '0 1,2 * * *']) {
        await assert.rejects(buildEdgeOne(standalone, 'frontend-dist', invalid), /MAINTENANCE_CRON/);
        assert.deepEqual(await readSchedules(), [initial]);
    }
    await buildEdgeOne(standalone, 'frontend-dist', ' OFF ');
    assert.deepEqual(await readSchedules(), []);
    const cloud = join(standalone, 'cloud-functions');
    assert.ok(!(await readdir(cloud)).includes('maintenance.js'));
    const disabledRuntime = await readFile(join(cloud, 'runtime.mjs'), 'utf8');
    assert.ok(!disabledRuntime.includes(initial.payload.token));
    const disabled = await import(pathToFileURL(join(cloud, 'runtime.mjs')) + '?disabled');
    const blocked = await call(disabled.maintenance, '/maintenance', {
        method: 'POST', body: JSON.stringify(initial.payload),
    });
    assert.equal(blocked.status, 404);
    assert.equal((await call(disabled.cloud, '/api/userConfig')).status, 200);
    await buildEdgeOne(standalone, 'frontend-dist', '  15  5 * * 1  ');
    const [custom] = await readSchedules();
    assert.equal(custom.cron, '15 5 * * 1');
    assert.equal(custom.timezone, 'UTC');
    assert.notEqual(custom.payload.token, initial.payload.token);
    assert.ok((await readdir(cloud)).includes('maintenance.js'));

    await buildEdgeOne(output, 'frontend-dist');
    assert.ok(!(await readdir(output)).includes('edge-functions'));
    for (const file of await readdir(output, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const path = join(file.parentPath, file.name);
        const bytes = await readFile(path);
        for (const secret of [secrets.EDGEONE_API_TOKEN, secrets.EDGEONE_PROJECT_NAME,
            secrets.TURSO_AUTH_TOKEN, secrets.OTHER_SECRET, env.CF_API_TOKEN, env.S3_SECRET_ACCESS_KEY, env.AUTH_CODE]) {
            assert.ok(!bytes.includes(secret), path);
        }
    }
    const load = async route => (await import(pathToFileURL(join(output, route + '.js')))).onRequest;
    const api = await load('cloud-functions/api/[[path]]');
    const upload = await load('cloud-functions/upload/index');
    const cloudFile = await load('cloud-functions/file/[[path]]');
    cloudHandler = cloudFile;
    const random = await load('cloud-functions/random/index');
    const maintenance = await load('cloud-functions/maintenance');
    const dav = await load('cloud-functions/dav/index');
    function call(handler, path, init = {}, config = runtime) {
        const request = new Request('https://img.test' + path, init);
        return handler({ env: config, request, clientIp: '192.0.2.1' });
    }

    // Reuse the same bundle with runtime settings. Invalid replacements must not reuse a cached connection.
    assert.equal((await call(api, '/api/userConfig', {}, { ...runtime, ...turso })).status, 200);
    assert.equal((await call(api, '/api/userConfig', {}, { IMGBED_CONFIG: '{}' })).status, 503);
    assert.equal((await call(api, '/api/manage/list', {}, { ...runtime, BASIC_USER: '', BASIC_PASS: '' })).status, 401);
    assert.equal((await call(api, '/api/manage/list')).status, 401);
    assert.equal((await call(upload, '/upload', { method: 'POST' })).status, 401);
    assert.equal((await call(dav, '/dav', { method: 'OPTIONS' })).status, 204);
    assert.equal((await call(random, '/random', { method: 'OPTIONS' })).status, 200);
    assert.equal((await call(cloudFile, '/file-stream/old')).status, 404);
    assert.equal((await call(api, '/api/auth/adminLogin')).status, 405);
    const config = await (await call(api, '/api/userConfig')).json();
    assert.equal(config.serverRuntime, 'edgeone');
    assert.equal(config.supportsIndexRebuild, false);
    assert.deepEqual(config.uploadLimits, { maxFileSize: 6_000_000, chunked: false });
    assert.ok(!JSON.stringify(config).includes('test-token'));

    // A request advances one batch even when the runtime waits for background work before returning.
    const databaseOnly = { CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_API_TOKEN };
    const status = await call(api, '/api/manage/list?action=database-status', {}, databaseOnly);
    assert.equal(status.status, 200);
    assert.equal((await status.json()).database.task, 'fileQueries');
    assert.deepEqual(sqlite.db.prepare('SELECT id FROM database_migrations').pluck().all(), ['fileQueries']);

    const form = powerShellForm(new Uint8Array([0, 255, 128]));
    const external = '/upload?uploadChannel=external&autoRetry=false';
    assert.equal((await call(upload, external, form)).status, 401);
    form.headers.authCode = env.AUTH_CODE;
    const uploaded = await call(upload, external, form);
    assert.equal(uploaded.status, 200);
    const [link] = await uploaded.json();
    const record = await db.getWithMetadata(link.src.slice('/file/'.length));
    assert.equal(record.metadata.FileName, '测试 图片.png');
    assert.equal(record.metadata.ExternalLink, 'https://example.invalid/image.png');

    const headers = { authCode: env.AUTH_CODE, 'cf-connecting-ip': 'spoofed' };
    function sendFile(size) {
        const body = new FormData();
        body.append('file', new Blob([new Uint8Array(size).fill(7)], { type: 'image/jpeg' }), 'sample.jpg');
        return call(upload, '/upload?uploadChannel=s3&uploadFolder=photos&autoRetry=false', {
            method: 'POST', headers, body,
        });
    }

    assert.equal((await call(upload, '/upload?chunked=true', { method: 'OPTIONS' })).status, 204);
    assert.equal((await call(upload, '/upload?chunked=true', { method: 'POST' })).status, 401);
    assert.equal((await call(upload, '/upload', { method: 'POST', headers, body: 'bad form' })).status, 400);
    const cleanup = await call(upload, '/upload?chunked=true&cleanup=true&uploadId=old', { method: 'POST', headers });
    assert.equal(cleanup.status, 200);
    assert.equal((await cleanup.json()).success, true);
    for (const query of ['initChunked=true', 'chunked=true', 'chunked=true&merge=true']) {
        const result = await call(upload, '/upload?' + query, { method: 'POST', headers });
        assert.equal(result.status, 413);
    }
    for (const action of ['getUploadUrl', 'commitUpload', 'completeMultipart']) {
        assert.equal((await call(upload, '/upload/huggingface/' + action, { method: 'POST', headers })).status, 404);
    }
    const max = config.uploadLimits.maxFileSize;
    const oversized = await sendFile(max + 1);
    assert.equal(oversized.status, 413);
    assert.equal(oversized.headers.get('Cache-Control'), 'no-store');
    await db.put('manage@sysConfig@others', JSON.stringify({
        webDAV: { enabled: true, uploadChannel: 's3', username: 'user', password: 'pass' },
        randomImageAPI: { enabled: true },
    }));
    const davHeaders = { Authorization: 'Basic ' + btoa('user:pass') };
    const largePut = { method: 'PUT', body: new Uint8Array(max + 1) };
    assert.equal((await call(dav, '/dav/large.bin', largePut)).status, 401);
    for (const extra of [{}, { 'Content-Length': '1' }, { 'Content-Length': String(max + 1) }]) {
        const put = await call(dav, '/dav/large.bin', { ...largePut, headers: { ...davHeaders, ...extra } });
        assert.equal(put.status, 413);
    }
    assert.equal(stored, undefined);
    const sample = new Uint8Array([1, 2, 3]);
    const put = await call(dav, '/dav/small.bin', { method: 'PUT', headers: davHeaders, body: sample });
    assert.equal(put.status, 201, await put.text());
    assert.deepEqual(stored, sample);

    const uploadResponse = await sendFile(max);
    const text = await uploadResponse.text();
    assert.equal(uploadResponse.status, 200, text);
    const [{ src }] = JSON.parse(text);
    const file = await db.getWithMetadata(src.slice('/file/'.length));
    assert.equal(file.metadata.UploadIP, '192.0.2.1');
    assert.equal(file.metadata.FileSizeBytes, max);
    const randomPath = '/random?dir=photos&type=img';
    const randomImage = await call(random, randomPath);
    assert.equal(randomImage.status, 200);
    assert.equal(randomImage.headers.get('Content-Length'), String(max));
    assert.deepEqual(new Uint8Array(await randomImage.arrayBuffer()), stored);
    queries = 0;
    const head = await call(cloudFile, src, { method: 'HEAD' });
    assert.equal(head.headers.get('X-File-Size'), String(max));
    assert.equal(queries, 1);
    for (omitLength of [false, true]) {
        queries = 0;
        const response = await call(cloudFile, src);
        assert.equal(response.status, 200);
        assert.equal(queries, 1);
        assert.equal(response.headers.get('Content-Length'), String(max));
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), stored);
    }
    await db.put('manage@sysConfig@security', JSON.stringify({ access: { imageTransformEnabled: true } }));
    assert.equal((await call(cloudFile, src + '?width=100')).status, 501);
    assert.equal((await call(cloudFile, src + '?width=100&fallback=original')).status, 200);

    // Simulate an older, larger object including a response with no declared length.
    const responseLimit = 6 * 1024 ** 2;
    stored = new Uint8Array(responseLimit);
    omitLength = true;
    const exact = await call(cloudFile, src);
    assert.equal(exact.status, 200);
    assert.equal((await exact.arrayBuffer()).byteLength, responseLimit);
    stored = new Uint8Array(responseLimit + 1);
    for (omitLength of [true, false]) {
        const tooLarge = await call(cloudFile, src);
        assert.equal(tooLarge.status, 413);
        assert.equal(tooLarge.headers.get('Cache-Control'), 'no-store');
    }
    const partial = await call(cloudFile, src, { headers: { Range: 'bytes=0-15' } });
    assert.equal(partial.status, 206);
    assert.equal((await partial.arrayBuffer()).byteLength, 16);
    const randomError = await call(random, randomPath);
    assert.equal(randomError.status, 413);
    assert.equal(randomError.headers.get('Cache-Control'), 'no-store');
    const davError = await call(dav, '/dav/' + src.slice('/file/'.length), { headers: davHeaders });
    assert.equal(davError.status, 413);
    assert.match(await davError.text(), /6 MiB/);

    await db.put('expired.jpg', '', { metadata: { Channel: 'External', TimeStamp: 1, ExpiresAt: 2 } });
    assert.equal((await call(cloudFile, '/file/expired.jpg')).status, 404);
    assert.equal((await call(cloudFile, '/file/manage@sysConfig@security')).status, 404);
    const { schedules } = JSON.parse(await readFile(join(output, 'edgeone.json'), 'utf8'));
    assert.equal(schedules[0].cron, '0 2 * * *');
    assert.equal((await call(maintenance, '/maintenance', { method: 'POST', body: '{}' })).status, 403);
    assert.ok(await db.getWithMetadata('expired.jpg'));
    const result = await call(maintenance, '/maintenance', {
        method: 'POST', body: JSON.stringify(schedules[0].payload),
    });
    assert.equal(result.status, 200);
    assert.equal(await db.getWithMetadata('expired.jpg'), null);
    unavailable = true;
    const logs = [];
    const originalError = console.error;
    try {
        console.error = (...args) => logs.push(args.join(' '));
        const denied = await call(cloudFile, src);
        assert.equal(denied.status, 503);
        assert.doesNotMatch(await denied.text(), /private error|test-token/);
        assert.doesNotMatch(logs.join(' '), /private error|test-token/);
    } finally {
        console.error = originalError;
    }
}

try {
    await prepareDatabase(createRemoteD1(deployment, remoteFetch));
    globalThis.fetch = remoteFetch;
    await verify();
    console.log('EdgeOne passed: cloud functions, deployment secrets, maintenance, auth, D1 REST, upload limits, S3 and range reads');
} finally {
    globalThis.fetch = originalFetch;
    sqlite.db.close();
    await rm(output, { recursive: true, force: true });
}
