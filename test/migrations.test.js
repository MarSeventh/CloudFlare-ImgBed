import { checkDatabaseConfig, getDatabase } from '../functions/utils/databaseAdapter.js';
import assert from 'node:assert/strict';
import { runMigrationBatches, databaseStatus, runDatabaseMigrations } from '../database/migrate.js';
import { sqlMigrationStore } from '../database/sqlMigrations.js';
import { sqliteDatabase } from './helpers/database.js';
import { createContext } from './helpers/context.js';
import { loadFunction } from './helpers/loadFunction.js';

describe('Background database migrations', () => {
    it('backs off when quota prevents checkpoint access and lets an administrator retry', async () => {
        const { sqlite } = await sqliteDatabase();
        let attempts = 0;
        const binding = {
            prepare() {
                attempts++;
                throw new Error('D1_ERROR: exceeded daily rows read limit');
            },
        };
        const env = { img_d1: binding };
        try {
            const paused = await runDatabaseMigrations(env);
            assert.equal(paused.error, 'quota');
            assert.equal(paused.status, 'retrying');
            assert.deepEqual(await databaseStatus(env), paused);
            assert.deepEqual(await runDatabaseMigrations(env), paused);
            assert.equal(attempts, 1);
            binding.prepare = sqlite.prepare.bind(sqlite);
            assert.equal((await runDatabaseMigrations(env, { retry: true })).status, 'ready');
        } finally {
            sqlite.db.close();
        }
    });

    it('claims one SQL batch across concurrent workers and rejects late checkpoints', async () => {
        const { sqlite } = await sqliteDatabase();
        try {
            const store = sqlMigrationStore(sqlite);
            let calls = 0;
            const task = {
                id: 'test', version: '1',
                async run() {
                    calls++;
                    return { processed: 10, done: true };
                },
            };
            const db = { type: 'D1', binding: sqlite, store, tasks: [task] };
            const run = () => runMigrationBatches(db, { maxBatches: 1 });
            await Promise.all([run(), run(), run()]);
            assert.equal(calls, 1);
            assert.equal((await store.read('test')).processed, 10);

            const expired = { owner: 'old', status: 'running', processed: 3, updatedAt: Date.now() - 180000 };
            await store.claim('expired', null, expired);
            task.id = 'expired';
            assert.equal((await run()).status, 'ready');
            assert.equal(await store.save('expired', expired.owner, expired), false);
            assert.equal((await store.read('expired')).processed, 13);
        } finally {
            sqlite.db.close();
        }
    });

    it('pauses on quota errors, stops after repeated failures and retries from the management API', async () => {
        const { sqlite } = await sqliteDatabase();
        const env = { img_d1: sqlite };
        const realNow = Date.now;
        let now = realNow();
        Date.now = () => now;
        try {
            sqlite.exec(`
                INSERT INTO files(id, metadata) VALUES ('album/a', '{"TimeStamp":1}');
                CREATE TRIGGER quota BEFORE UPDATE OF timestamp ON files
                BEGIN SELECT RAISE(ABORT, 'D1_ERROR: exceeded daily rows written limit, private details'); END;
            `);
            const run = () => runDatabaseMigrations(env);
            let info = await run();
            assert.equal(info.status, 'retrying');
            assert.equal(info.error, 'quota');
            assert.ok(info.retryAt > now);
            assert.deepEqual(await run(), info);
            assert.doesNotMatch(JSON.stringify(info), /private details|owner|cursor/);
            for (let attempt = 0; attempt < 3; attempt++) {
                now = info.retryAt;
                info = await run();
            }
            assert.equal(info.status, 'failed');
            sqlite.exec('DROP TRIGGER quota');
            assert.deepEqual(await run(), info);

            const route = await loadFunction('functions/api/manage/list.js', { databaseStatus, runDatabaseMigrations });
            const retry = method => route.onRequest(createContext('https://test/api/manage/list?action=database-retry', { env, method }));
            assert.equal((await retry('GET')).status, 405);
            const response = await retry('POST');
            assert.equal(response.status, 200);
            assert.equal((await response.json()).database.processed, 1);
            assert.equal((await run()).status, 'ready');
            assert.equal(await sqlite.prepare('SELECT directory FROM files').first('directory'), 'album/');
        } finally {
            Date.now = realNow;
            sqlite.db.close();
        }
    });

    it('reports the runtime database and does no migration I/O for KV with no tasks', async () => {
        const { sqlite } = await sqliteDatabase();
        try {
            const img_url = { get() { assert.fail('unexpected KV migration read'); } };
            const env = { img_url, img_d1: sqlite };
            assert.equal((await runDatabaseMigrations(env)).type, 'KV');
            assert.equal((await databaseStatus(env)).version, null);
            assert.equal(await sqlite.prepare('SELECT id FROM database_migrations').first(), null);
            const malformed = { img_url: { get: true }, img_d1: sqlite };
            assert.equal(checkDatabaseConfig(malformed).usingD1, true);
            assert.equal(getDatabase(malformed).type, 'd1');
            assert.equal((await databaseStatus(malformed)).type, 'SQLite');
            sqlite.provider = 'turso';
            assert.equal((await databaseStatus({ img_d1: sqlite })).type, 'Turso');
        } finally {
            sqlite.db.close();
        }
    });
});
