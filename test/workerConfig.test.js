import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { unstable_readConfig as readWorkerConfig } from 'wrangler';
import { prepareWorkerDatabase } from '../deploy/worker/prepare-database.js';
import { SqliteD1 } from '../deploy/server/sqliteD1.js';
import { d1Response } from './helpers/database.js';
import { configureSchedule } from '../deploy/worker/configure-schedule.js';

describe('Worker deployment config', function () {
    this.timeout(10000);
    let directory;

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'imgbed-worker-config-'));
        copyFileSync('deploy/worker/generate-toml.js', join(directory, 'generate.mjs'));
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    function generate(config, extra = {}) {
        const env = { ...process.env };
        for (const key of ['WRANGLER_CONFIG', 'WORKER_NAME', 'WORKER_VARS', 'D1_DATABASE_ID', 'KV_NAMESPACE_ID', 'R2_BUCKET_NAME', 'MAINTENANCE_CRON', 'EXPIRY_CLEANUP_CRON']) {
            delete env[key];
        }
        Object.assign(env, { RUNNER_TEMP: directory, GITHUB_OUTPUT: join(directory, 'outputs'), ...extra });
        if (config !== undefined) env.WRANGLER_CONFIG = config;
        const result = spawnSync(process.execPath, [join(directory, 'generate.mjs')], { env, encoding: 'utf8' });
        const output = join(directory, 'wrangler.toml');
        return { ...result, toml: existsSync(output) ? readFileSync(output, 'utf8') : null };
    }

    it('keeps Cron out of deployment and secret generation even when the schedule is invalid', () => {
        const result = generate(JSON.stringify({ workers_dev: false, observability: { enabled: true } }), {
            D1_DATABASE_ID: 'database-test', KV_NAMESPACE_ID: 'kv-test', R2_BUCKET_NAME: 'bucket-test',
            MAINTENANCE_CRON: 'invalid',
            WORKER_VARS: JSON.stringify({ TEXT: 'public-value', SECRET: { value: 'secret-value', type: 'secret' } }),
        });
        assert.equal(result.status, 0, result.stderr);
        const config = readWorkerConfig({ config: join(directory, 'wrangler.toml') }, { hideWarnings: true });
        assert.equal(config.assets.binding, 'ASSETS');
        assert.equal(config.cache.enabled, true);
        assert.equal(config.vars.WORKERS_CACHE_ENABLED, 'true');
        assert.ok(Array.isArray(config.assets.run_worker_first));
        assert.ok(config.assets.run_worker_first.includes('!/js/*'));
        assert.ok(config.assets.run_worker_first.includes('!/css/*'));
        assert.equal(config.workers_dev, false);
        assert.equal(config.observability.enabled, true);
        assert.ok(config.compatibility_flags.includes('global_fetch_strictly_public'));
        assert.equal(config.d1_databases[0].database_id, 'database-test');
        assert.equal(config.kv_namespaces[0].id, 'kv-test');
        assert.equal(config.r2_buckets[0].bucket_name, 'bucket-test');
        assert.equal(config.triggers?.crons, undefined);
        assert.equal(config.vars.TEXT, 'public-value');
        assert.ok(!result.toml.includes('secret-value'));
        assert.ok(!(result.stdout + result.stderr).includes('secret-value'));
        assert.deepEqual(JSON.parse(readFileSync(join(directory, 'worker-secrets.json'), 'utf8')), { SECRET: 'secret-value' });
    });

    it('can disable Workers Cache without losing other Wrangler settings', () => {
        const result = generate(JSON.stringify({ cache: { enabled: false }, observability: { enabled: true } }));
        assert.equal(result.status, 0, result.stderr);
        const config = readWorkerConfig({ config: join(directory, 'wrangler.toml') }, { hideWarnings: true });
        assert.equal(config.cache.enabled, false);
        assert.equal(config.vars.WORKERS_CACHE_ENABLED, 'false');
        assert.equal(config.observability.enabled, true);
    });

    for (const [reason, config] of [['invalid cache switch', '{"cache":{"enabled":"false"}}'], ['override of a managed binding', '{"assets":{}}'], ['inline triggers', '{"triggers":{}}'], ['malformed JSON', '{']]) {
        it(`refuses to deploy with ${reason}`, () => {
            const result = generate(config);
            assert.notEqual(result.status, 0);
            assert.equal(result.toml, null);
            assert.equal(existsSync(join(directory, 'outputs')), false);
        });
    }
});

describe('Worker maintenance schedule', () => {
    const env = { WORKER_NAME: 'photos', CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_API_TOKEN: 'test-token' };

    it('uses the deployed Worker name and applies one schedule, with off taking precedence over legacy settings', async () => {
        const updates = [];
        const request = async (url, options) => {
            assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/photos/schedules');
            assert.equal(options.method, 'PUT');
            assert.equal(options.headers.Authorization, 'Bearer test-token');
            updates.push(JSON.parse(options.body));
            return Response.json({ success: true });
        };
        const legacy = { ...env, EXPIRY_CLEANUP_CRON: '0 * * * *' };
        await configureSchedule(env, request);
        await configureSchedule({ ...legacy, MAINTENANCE_CRON: '' }, request);
        await configureSchedule({ ...legacy, MAINTENANCE_CRON: '*/15  * * * *' }, request);
        await configureSchedule({ ...legacy, MAINTENANCE_CRON: 'off' }, request);
        assert.deepEqual(updates, [
            [{ cron: '*/30 * * * *' }], [{ cron: '0 * * * *' }], [{ cron: '*/15 * * * *' }], [],
        ]);
    });

    it('never clears schedules on invalid input or a rejected update', async () => {
        const updates = [];
        const reject = async (url, options) => {
            updates.push(JSON.parse(options.body));
            return Response.json({ success: false }, { status: 400 });
        };
        await assert.rejects(configureSchedule({ ...env, MAINTENANCE_CRON: 'invalid' }, reject), /five-field/);
        await assert.rejects(configureSchedule(env, reject), /HTTP 400/);
        assert.deepEqual(updates, [[{ cron: '*/30 * * * *' }]]);
    });
});

describe('Worker database deployment', () => {
    const credentials = { CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_API_TOKEN: 'test-token' };
    const endpoint = 'https://api.cloudflare.com/client/v4/accounts/account/d1/database';

    it('creates D1 once, upgrades the same database and leaves a ready database unchanged', async () => {
        const binding = new SqliteD1(':memory:');
        try {
            const database = { name: 'photos-db', uuid: 'photos-id' };
            const env = { ...credentials, WORKER_NAME: 'photos' };
            let creations = 0;
            const schemaVersion = () => binding.db.pragma('schema_version', { simple: true });
            async function request(url, options) {
                assert.equal(options.headers.Authorization, 'Bearer test-token');
                assert.equal(options.redirect, 'error');
                if (options.method === 'GET') {
                    const { searchParams } = new URL(url);
                    assert.equal(searchParams.get('name'), database.name);
                    if (searchParams.get('page') === '1') {
                        return Response.json({
                            success: true, result: [{ name: 'photos-db-old', uuid: 'wrong' }],
                            result_info: { total_pages: creations ? 2 : 1 },
                        });
                    }
                    return Response.json({ success: true, result: [database] });
                }
                if (url === endpoint) {
                    assert.deepEqual(JSON.parse(options.body), { name: database.name });
                    creations++;
                    return Response.json({ success: true, result: database });
                }
                assert.equal(url, endpoint + '/photos-id/query');
                return d1Response(binding, JSON.parse(options.body));
            }

            const expected = { id: database.uuid, name: database.name };
            assert.deepEqual(await prepareWorkerDatabase(env, request), expected);
            await binding.prepare("INSERT INTO files (id, metadata) VALUES ('kept.jpg', '{}')").run();
            await binding.prepare('ALTER TABLE files DROP COLUMN tags').run();
            assert.deepEqual(await prepareWorkerDatabase(env, request), expected);
            assert.deepEqual(await binding.prepare('SELECT id, tags FROM files').first(), { id: 'kept.jpg', tags: null });
            const ready = schemaVersion();
            assert.deepEqual(await prepareWorkerDatabase(env, request), expected);
            assert.equal(creations, 1);
            assert.equal(schemaVersion(), ready);

            const explicit = { ...credentials, D1_DATABASE_ID: 'photos-id' };
            await binding.prepare('DROP INDEX idx_files_expires').run();
            assert.deepEqual(await prepareWorkerDatabase(explicit, (url, options) => {
                assert.equal(url, endpoint + '/photos-id/query');
                return request(url, options);
            }), { id: 'photos-id' });
            const indexes = binding.db.pragma('index_list(files)').map(index => index.name);
            assert.ok(indexes.includes('idx_files_ip_recent') && indexes.includes('idx_files_expires'));
        } finally {
            binding.db.close();
        }
    });

    it('skips D1 entirely when KV is in use, including legacy dual bindings', async () => {
        const request = () => assert.fail('KV must not call D1');
        const kv = { KV_NAMESPACE_ID: 'kv-id' };
        assert.equal(await prepareWorkerDatabase(kv, request), null);
        assert.equal(await prepareWorkerDatabase({ ...kv, D1_DATABASE_ID: 'unused' }, request), null);
    });

    it('never creates a replacement after an API failure or a bad explicit ID', async () => {
        const calls = [];
        const denied = async (url, options) => {
            calls.push([options.method, url]);
            return new Response('private error', { status: 403 });
        };
        await assert.rejects(prepareWorkerDatabase({}, denied), /CLOUDFLARE_ACCOUNT_ID/);
        await assert.rejects(prepareWorkerDatabase(credentials, denied), /Cannot list D1 databases.*403/);
        await assert.rejects(prepareWorkerDatabase({ ...credentials, D1_DATABASE_ID: 'missing' }, denied),
            /Cannot query D1.*D1 Edit/);
        assert.equal(calls.length, 2);
        assert.equal(calls[0][0], 'GET');
        assert.deepEqual(calls[1], ['POST', endpoint + '/missing/query']);
    });

    it('stops before querying an unconfirmed database and keeps credentials out of errors', async () => {
        const failed = async () => { throw new Error('Invalid Authorization header: test-token'); };
        await assert.rejects(prepareWorkerDatabase(credentials, failed),
            error => error.message.includes('Cloudflare D1 API') && !error.message.includes('test-token'));
        const responses = [
            { success: false, errors: [{ code: 7406, message: 'private error' }] },
            { success: true, result: { name: 'different-db', uuid: 'wrong' } },
        ];
        for (const body of responses) {
            const request = async (url, options) => {
                if (options.method === 'GET') return Response.json({ success: true, result: [] });
                assert.equal(url, endpoint);
                return Response.json(body);
            };
            await assert.rejects(prepareWorkerDatabase(credentials, request),
                body.success ? /expected D1 database/ : /database quota/);
        }
    });

    it('rechecks the exact default name after a concurrent creation and rejects unrelated tables', async () => {
        const database = { name: 'cloudflare-imgbed-db', uuid: 'existing' };
        let created = false;
        const request = async (url, options) => {
            if (options.method === 'GET') {
                return Response.json({ success: true, result: created ? [database] : [] });
            }
            if (url === endpoint) {
                assert.deepEqual(JSON.parse(options.body), { name: database.name });
                created = true;
                return Response.json({ success: false, errors: [{ code: 7502 }] }, { status: 400 });
            }
            assert.equal(url, endpoint + '/existing/query');
            assert.match(JSON.parse(options.body).sql, /^SELECT type, name FROM sqlite_master/);
            const results = [{ name: 'unrelated', type: 'table' }];
            return Response.json({ success: true, result: [{ success: true, results, meta: {} }] });
        };
        await assert.rejects(prepareWorkerDatabase(credentials, request), /empty database/);
    });
});
