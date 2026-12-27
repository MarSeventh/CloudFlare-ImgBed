import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { unstable_readConfig as readWorkerConfig } from 'wrangler';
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

    for (const [reason, config] of [['override of a managed binding', '{"assets":{}}'], ['inline triggers', '{"triggers":{}}'], ['malformed JSON', '{']]) {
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
