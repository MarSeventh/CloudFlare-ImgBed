import assert from 'node:assert/strict';
import { migrationPlan, runMigrationBatches } from '../database/migrate.js';
import { sqlMigrationStore } from '../database/sqlMigrations.js';
import { fileStatus, uploadIPs } from '../database/migrations/v2.8.3-1_file_status.js';
import { migrationUnavailable } from '../functions/utils/migrationResponse.js';
import { withProjectHeaders } from '../functions/utils/projectHeaders.js';
import { createContext } from './helpers/context.js';
import { sqliteDatabase } from './helpers/database.js';
import { loadFunction } from './helpers/loadFunction.js';

// Exercise the request gate with a blocking task followed by a normal background task.
async function fixture(run) {
    const sqlVersions = [
        { version: '2.8.3-1', tasks: [fileStatus, uploadIPs] },
        { version: '3', tasks: [{ id: 'convert', mode: 'blocking', run }] },
    ];
    const migrations = await loadFunction('database/migrate.js', {
        sqlVersions, kvVersions: [], installedVersions: new WeakMap(), sqlMigrationStore,
    });
    const middleware = await loadFunction('functions/_middleware.js', { ...migrations, migrationUnavailable, withProjectHeaders });
    const list = await loadFunction('functions/api/manage/list.js', { ...migrations, migrationUnavailable });
    const { sqlite } = await sqliteDatabase();
    const env = { img_d1: sqlite };
    async function call(path, method = 'GET') {
        const context = createContext('https://test' + path, { method, env });
        context.data = { serverRuntime: 'node' };
        context.next = () => path.startsWith('/api/manage/list') ? list.onRequest(context) : new Response('ok');
        return middleware.onRequest(context);
    }
    return { call, sqlite, env, migrations };
}

describe('Blocking migrations', () => {
    it('advances one batch before a request and keeps writes and maintenance paused until completion', async () => {
        let calls = 0;
        const { call, sqlite, env, migrations } = await fixture(async () => ({ processed: 1, done: ++calls === 3 }));
        try {
            assert.ok(migrations.needsBlockingCheck(env));
            const blocked = await call('/upload', 'POST');
            assert.equal(blocked.status, 503);
            assert.equal(blocked.headers.get('Retry-After'), '5');
            assert.equal(blocked.headers.get('Cache-Control'), 'no-store');
            assert.deepEqual(await blocked.json(), { success: false, error: 'DATABASE_UPGRADING' });
            assert.equal(calls, 1);
            const maintenance = await loadFunction('functions/utils/maintenanceService.js', migrations);
            const result = await maintenance.runMaintenanceJob(env, 'node');
            assert.equal(result.database.processed, 2);
            assert.equal(await (await call('/file/example')).text(), 'ok');
            assert.equal(migrations.needsBlockingCheck(env), false);
            assert.equal((await call('/upload', 'POST')).status, 200);
            assert.equal(calls, 3);
        } finally {
            sqlite.db.close();
        }
    });

    it('keeps login, status and manual retry available during backoff without disclosing task errors', async () => {
        let fail = true;
        const { call, sqlite } = await fixture(async () => {
            if (fail) throw new Error('private details');
            return { processed: 1, done: true };
        });
        try {
            const response = await call('/dav/data', 'PUT');
            assert.equal(response.status, 503);
            assert.ok(Number(response.headers.get('Retry-After')) > 0);
            assert.equal((await call('/api/auth/adminLogin', 'POST')).status, 200);
            assert.equal((await call('/api/auth/sessionCheck')).status, 200);
            assert.equal((await call('/api/userConfig')).status, 200);
            assert.equal((await call('/api/manage/list?action=delete-operations')).status, 503);
            const info = await call('/api/manage/list?action=info');
            assert.equal(info.status, 503);
            const { database } = await info.json();
            assert.equal(database.status, 'retrying');
            assert.equal(database.mode, 'blocking');
            assert.doesNotMatch(JSON.stringify(database), /private details/);
            const status = await call('/api/manage/list?action=database-status');
            assert.deepEqual((await status.json()).database, database);
            fail = false;
            const retry = await call('/api/manage/list?action=database-retry', 'POST');
            const resumed = (await retry.json()).database;
            assert.equal(resumed.mode, 'background');
            assert.equal(resumed.status, 'pending');
            assert.equal((await call('/file/example')).status, 200);
        } finally {
            sqlite.db.close();
        }
    });

    it('prioritizes blocking work without marking older background tasks complete', async () => {
        const calls = [];
        const task = (id, mode) => ({
            id, mode,
            async run() { calls.push(id); return { processed: 1, done: true }; },
        });
        const background = { version: '1', tasks: [task('history', 'background')] };
        const required = { version: '2', tasks: [task('conversion', 'blocking')] };
        const plan = migrationPlan([background, required]);
        assert.throws(() => migrationPlan([background, background]), /Duplicate database version/);
        assert.throws(() => migrationPlan([background, { ...background, version: '2' }]), /Duplicate migration id/);
        assert.throws(() => migrationPlan([{ version: '3', tasks: [task('bad', 'invalid')] }]), /Unknown/);
        const { sqlite } = await sqliteDatabase();
        try {
            const store = sqlMigrationStore(sqlite);
            const db = { ...plan, type: 'D1', binding: sqlite, store };
            const pending = await runMigrationBatches(db, { maxBatches: 1 });
            assert.equal(pending.mode, 'background');
            assert.equal(pending.task, 'history');
            assert.deepEqual(calls, ['conversion']);
            assert.equal(await store.read('history'), null);
            const info = await runMigrationBatches(db, { maxBatches: 10 });
            assert.equal(info.version, '2');
            assert.deepEqual(calls, ['conversion', 'history']);
        } finally {
            sqlite.db.close();
        }
    });
});
