import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { sqliteDatabase } from '../helpers/database.js';
import { powerShellForm } from '../helpers/powerShellForm.mjs';
import { createRemoteD1 } from '../../deploy/common/remoteD1.js';
import { deploymentConfig } from '../../deploy/edgeone/config.js';
import { prepareDatabase } from '../../deploy/edgeone/schema.js';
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

// Only explicitly selected GitHub secrets may reach the two server bundles.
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
    '{"EDGEONE_API_TOKEN":"private-value"}', '{"CF_API_TOKEN":"private-value"}',
    '{"BAD":{"type":"other","value":"private-value"}}']) {
    assert.throws(() => deploymentConfig({ ...turso, EDGEONE_VARS: json }),
        error => error.message.includes('EDGEONE_VARS') && !error.message.includes('private-value'));
}
const { CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_API_TOKEN, ...site } = env;
const secrets = {
    CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_API_TOKEN,
    MAINTENANCE_CRON: 'off',
    EDGEONE_API_TOKEN: 'never-ship-this-token', EDGEONE_PROJECT_NAME: 'deployment-only-project',
    TURSO_DATABASE_URL: turso.TURSO_DATABASE_URL, TURSO_AUTH_TOKEN: 'unused-provider-token',
    DB_PROVIDER: 'd1', OTHER_SECRET: 'unrelated-runner-secret',
    EDGEONE_VARS: JSON.stringify({
        ...site, S3_PATH_STYLE: true, AUTH_CODE: { value: site.AUTH_CODE, type: 'secret' },
    }),
};
const deployment = deploymentConfig(secrets);
assert.deepEqual(deployment, { ...env, DB_PROVIDER: 'd1' });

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

const { sqlite, db } = await sqliteDatabase();
const output = await mkdtemp(join(tmpdir(), 'imgbed-edgeone-'));
const originalFetch = globalThis.fetch;
const parts = [];
let merged = false;
let unavailable = false;

async function remoteFetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === 'api.cloudflare.com') {
        assert.equal(url.pathname, '/client/v4/accounts/account/d1/database/database/query');
        assert.equal(request.headers.get('authorization'), 'Bearer test-token');
        if (unavailable) return new Response('private error', { status: 429 });
        const { sql, params } = await request.json();
        const statement = sqlite.db.prepare(sql);
        const results = statement.reader ? statement.all(...params) : [];
        const meta = statement.reader ? { changes: 0 } : statement.run(...params);
        return Response.json({ success: true, result: [{ success: true, results, meta }] });
    }

    assert.equal(url.hostname, 'storage.test');
    if (url.searchParams.has('uploads')) {
        return new Response('<InitiateMultipartUploadResult><UploadId>session</UploadId></InitiateMultipartUploadResult>');
    }
    if (request.method === 'PUT') {
        const part = Number(url.searchParams.get('partNumber'));
        parts[part - 1] = new Uint8Array(await request.arrayBuffer());
        return new Response(null, { headers: { ETag: '"part-' + part + '"' } });
    }
    if (request.method === 'POST') {
        assert.match(await request.text(), /part-1.*part-2/s);
        merged = true;
        return new Response('<CompleteMultipartUploadResult><ETag>ok</ETag></CompleteMultipartUploadResult>');
    }
    if (request.method === 'HEAD') {
        return new Response(null, { headers: { 'Content-Length': String(parts[0].length + parts[1].length) } });
    }
    assert.equal(request.method, 'GET');
    assert.equal(merged, true);
    return new Response(new Blob(parts), { headers: { 'Content-Length': String(parts[0].length + parts[1].length) } });
}

async function verifySchema() {
    const local = new SqliteD1(':memory:');
    try {
        const db = createRemoteD1(env, async (input, init) => {
            const { sql, params } = JSON.parse(init.body);
            const statement = local.db.prepare(sql);
            const results = statement.reader ? statement.all(...params) : [];
            const meta = statement.reader ? {} : statement.run(...params);
            return Response.json({ success: true, result: [{ success: true, results, meta }] });
        });
        local.exec('CREATE TABLE unrelated (id TEXT)');
        await assert.rejects(prepareDatabase(db), /empty database/);
        local.exec('DROP TABLE unrelated; CREATE TABLE files(id TEXT)');
        await assert.rejects(prepareDatabase(db), /No compatible migration/);
        assert.equal(local.db.prepare('SELECT count(*) FROM sqlite_master').pluck().get(), 1);
        local.exec('DROP TABLE files');
        assert.ok(await prepareDatabase(db) > 0);
        assert.equal(await prepareDatabase(db), 0);
        const schema = 'SELECT type, name FROM sqlite_master ORDER BY type, name';
        assert.deepEqual(local.db.prepare(schema).all(), sqlite.db.prepare(schema).all());

        local.exec(`
            INSERT INTO files (id, metadata) VALUES ('kept.png', '{}');
            INSERT INTO settings (key, value) VALUES ('manage@index', 'legacy');
            INSERT INTO settings (key, value) VALUES ('manage@index_1', 'chunk');
            INSERT INTO settings (key, value) VALUES ('manage@sysConfig@upload', 'keep');
            CREATE TABLE index_operations (id TEXT);
            CREATE TABLE index_metadata (key TEXT);
            CREATE INDEX idx_files_timestamp ON files(timestamp DESC);
            CREATE INDEX idx_files_directory ON files(directory);
            DROP INDEX idx_files_tags;
            ALTER TABLE files DROP COLUMN tags;
            DROP INDEX idx_files_timestamp_id;
            DROP INDEX idx_files_directory_timestamp_id;
            DROP INDEX idx_files_expires;
            DROP TRIGGER update_files_updated_at;
        `);
        assert.equal(await prepareDatabase(db), 6);
        assert.equal(await prepareDatabase(db), 0);
        assert.deepEqual(await db.prepare('SELECT id, tags FROM files').first(), { id: 'kept.png', tags: null });
        assert.equal(await db.prepare("SELECT value FROM settings WHERE key = 'manage@index'").first('value'), 'legacy');
        assert.equal(await db.prepare('SELECT count(*) AS n FROM index_operations').first('n'), 0);
        await db.prepare('UPDATE files SET updated_at = NULL').run();
        assert.ok(await db.prepare('SELECT updated_at FROM files').first('updated_at'));

        // 已按 v2.8.0 要求清理的数据库，重复部署不能恢复旧表、索引或分块。
        local.exec(await readFile('database/migrations/v2.8.0_use_native_file_indexes.sql', 'utf8'));
        assert.equal(await prepareDatabase(db), 0);
        assert.equal(await prepareDatabase(db), 0);
        assert.deepEqual(local.db.prepare(schema).all(), sqlite.db.prepare(schema).all());
        assert.deepEqual((await db.prepare('SELECT key, value FROM settings').all()).results,
            [{ key: 'manage@sysConfig@upload', value: 'keep' }]);
        assert.equal(await db.prepare('SELECT id FROM files').first('id'), 'kept.png');
    } finally {
        local.db.close();
    }
}

async function verify() {
    await writeFile(join(output, 'package.json'), '{"type":"module"}');
    const standalone = join(output, 'standalone');
    const manifest = join(standalone, 'edgeone.json');
    const readSchedules = async () => JSON.parse(await readFile(manifest, 'utf8')).schedules;
    await buildEdgeOne(standalone, 'frontend-dist', undefined, '   ');
    const [initial] = await readSchedules();
    assert.equal(initial.cron, '0 2 * * *');
    assert.equal(initial.timezone, 'UTC');
    assert.equal(initial.path, '/maintenance');
    assert.equal(initial.method, 'POST');
    const standaloneApi = await import(pathToFileURL(join(standalone, 'cloud-functions/api/[[path]].js')));
    assert.equal((await call(standaloneApi.onRequest, '/api/userConfig')).status, 503);

    for (const invalid of ['bad', '0 2 * * * *', '65 2 * * *', '0 2 31 2 *', '*/30 * * * *', '0 1,2 * * *']) {
        await assert.rejects(buildEdgeOne(standalone, 'frontend-dist', deployment, invalid), /MAINTENANCE_CRON/);
        assert.deepEqual(await readSchedules(), [initial]);
    }
    await buildEdgeOne(standalone, 'frontend-dist', deployment, ' OFF ');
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
    await buildEdgeOne(standalone, 'frontend-dist', undefined, '  15  5 * * 1  ');
    const [custom] = await readSchedules();
    assert.equal(custom.cron, '15 5 * * 1');
    assert.equal(custom.timezone, 'UTC');
    assert.notEqual(custom.payload.token, initial.payload.token);
    assert.ok((await readdir(cloud)).includes('maintenance.js'));

    await buildEdgeOne(output, 'frontend-dist', deployment);
    const privateBundles = [
        join(output, 'cloud-functions', 'runtime.mjs'),
        join(output, 'edge-functions', 'runtime.mjs'),
    ];
    for (const file of await readdir(output, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const path = join(file.parentPath, file.name);
        const bytes = await readFile(path);
        for (const secret of [secrets.EDGEONE_API_TOKEN, secrets.EDGEONE_PROJECT_NAME,
            secrets.TURSO_AUTH_TOKEN, secrets.OTHER_SECRET]) {
            assert.ok(!bytes.includes(secret), path);
        }
        if (!privateBundles.includes(path)) {
            for (const secret of [env.CF_API_TOKEN, env.S3_SECRET_ACCESS_KEY, env.AUTH_CODE]) {
                assert.ok(!bytes.includes(secret), path);
            }
        }
    }
    const load = async route => (await import(pathToFileURL(join(output, route + '.js')))).onRequest;
    const api = await load('cloud-functions/api/[[path]]');
    const upload = await load('cloud-functions/upload/index');
    const edge = await load('edge-functions/file/[[path]]');
    const maintenance = await load('cloud-functions/maintenance');
    const dav = await load('cloud-functions/dav/index');
    function call(handler, path, init = {}, config = {}) {
        const request = new Request('https://img.test' + path, init);
        return handler({ env: config, request, clientIp: '192.0.2.1' });
    }

    // An empty Makers environment works. Conflicting console values cannot switch databases.
    assert.equal((await call(api, '/api/userConfig', {}, turso)).status, 200);
    assert.equal((await call(api, '/api/manage/list', {}, { BASIC_USER: '', BASIC_PASS: '' })).status, 401);
    assert.equal((await call(api, '/api/manage/list')).status, 401);
    assert.equal((await call(upload, '/upload', { method: 'POST' })).status, 401);
    assert.equal((await call(dav, '/dav', { method: 'OPTIONS' })).status, 204);
    assert.equal((await call(edge, '/api/manage/list')).status, 404);
    assert.equal((await call(api, '/api/auth/adminLogin')).status, 405);
    const config = await (await call(api, '/api/userConfig')).json();
    assert.equal(config.serverRuntime, 'edgeone');
    assert.equal(config.supportsIndexRebuild, false);
    assert.equal(config.uploadLimits.chunkSize, 5 * 1024 ** 2);
    assert.ok(!JSON.stringify(config).includes('test-token'));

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

    const fields = { originalFileName: 'sample.jpg', originalFileType: 'image/jpeg', totalChunks: '2' };
    async function submit(query, part) {
        const body = new FormData();
        for (const [key, value] of Object.entries(fields)) body.append(key, value);
        if (part !== undefined) {
            const size = part === 0 ? config.uploadLimits.chunkSize : 1;
            body.append('file', new Blob([new Uint8Array(size).fill(part + 1)]), 'sample.part');
            body.append('chunkIndex', String(part));
        }
        const headers = { authCode: env.AUTH_CODE, 'cf-connecting-ip': 'spoofed' };
        const result = await call(upload, '/upload?uploadChannel=s3&uploadFolder=photos&' + query,
            { method: 'POST', headers, body });
        const text = await result.text();
        assert.equal(result.status, 200, text);
        return JSON.parse(text);
    }

    fields.uploadId = (await submit('initChunked=true')).uploadId;
    await submit('chunked=true', 0);
    await submit('chunked=true', 1);
    const [{ src }] = await submit('chunked=true&merge=true');
    assert.equal(merged, true);
    const id = src.slice('/file/'.length);
    const file = await db.getWithMetadata(id);
    assert.equal(file.metadata.UploadIP, '192.0.2.1');
    assert.equal(file.metadata.FileSizeBytes, config.uploadLimits.chunkSize + 1);
    const head = await call(edge, src, { method: 'HEAD' });
    assert.equal(head.headers.get('X-File-Size'), String(file.metadata.FileSizeBytes));
    const response = await call(edge, src);
    assert.equal(response.status, 200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes.length, file.metadata.FileSizeBytes);
    assert.equal(bytes[0], 1);
    assert.equal(bytes.at(-1), 2);
    assert.equal(await db.get('upload_session_' + fields.uploadId), null);
    await db.put('manage@sysConfig@security', JSON.stringify({ access: { imageTransformEnabled: true } }));
    assert.equal((await call(edge, src + '?width=100')).status, 501);
    assert.equal((await call(edge, src + '?width=100&fallback=original')).status, 200);

    await db.put('expired.jpg', '', { metadata: { Channel: 'External', TimeStamp: 1, ExpiresAt: 2 } });
    assert.equal((await call(edge, '/file/expired.jpg')).status, 404);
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
        const denied = await call(edge, src);
        assert.equal(denied.status, 503);
        assert.doesNotMatch(await denied.text(), /private error|test-token/);
        assert.doesNotMatch(logs.join(' '), /private error|test-token/);
    } finally {
        console.error = originalError;
    }
}

try {
    await verifySchema();
    globalThis.fetch = remoteFetch;
    await verify();
    console.log('EdgeOne passed: deployment secrets, maintenance schedules, schema initialization and upgrades, generated handlers, auth, D1 REST, multipart S3, file reads and cleanup');
} finally {
    globalThis.fetch = originalFetch;
    sqlite.db.close();
    await rm(output, { recursive: true, force: true });
}
