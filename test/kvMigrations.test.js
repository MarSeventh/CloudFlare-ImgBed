import assert from 'node:assert/strict';
import { kvMigrationStore } from '../database/kvMigrations.js';
import { runMigrationBatches } from '../database/migrate.js';
import { readBackupSettings } from '../functions/utils/databaseAdapter.js';
import { memoryDatabase } from './helpers/loadFunction.js';

const id = 'test-upgrade';
const first = { status: 'running', owner: 'first', processed: 0, cursor: null };
const saved = { status: 'pending', owner: null, processed: 20, cursor: 'next-page' };
const second = { ...saved, status: 'running', owner: 'second' };
const done = { status: 'ready', owner: null, processed: 30, cursor: null };

describe('KV migration storage', () => {
    it('resumes ordered KV tasks one batch at a time and skips completed work', async () => {
        const binding = memoryDatabase();
        const store = kvMigrationStore(binding);
        const calls = [];
        const tasks = [
            {
                id: 'first', version: '1',
                async run(kv, cursor) {
                    assert.equal(kv, binding);
                    calls.push(['first', cursor]);
                    if (cursor === null) return { processed: 20, cursor: 'next-page', done: false };
                    return { processed: 10, done: true };
                },
            },
            {
                id: 'second', version: '2',
                async run(kv, cursor) {
                    calls.push(['second', cursor]);
                    return { processed: 1, done: true };
                },
            },
        ];
        const run = () => runMigrationBatches({ type: 'KV', binding, store, tasks }, { maxBatches: 5 });
        const realNow = Date.now;
        let now = realNow();
        Date.now = () => now;
        try {
            const partial = await run();
            assert.equal(partial.task, 'first');
            assert.equal(partial.processed, 20);
            assert.equal((await store.read('first')).cursor, 'next-page');
            assert.deepEqual(await run(), partial);
            assert.deepEqual(calls, [['first', null]]);

            now += 1100;
            const next = await run();
            assert.equal(next.version, '1');
            assert.equal(next.task, 'second');
            assert.equal(next.processed, 0);
            assert.equal((await store.read('first')).processed, 30);
            const ready = await run();
            assert.equal(ready.status, 'ready');
            assert.equal(ready.version, '2');
            assert.equal((await store.read('second')).version, '2');
            binding.put = async () => assert.fail('completed migrations must not write to KV');
            assert.deepEqual(await run(), ready);
            assert.deepEqual(calls, [['first', null], ['first', 'next-page'], ['second', null]]);
        } finally {
            Date.now = realNow;
        }
    });

    it('resumes from the committed cursor and keeps migration keys out of backups', async () => {
        const kv = memoryDatabase();
        const store = kvMigrationStore(kv);
        assert.equal(await store.read(id), null);
        assert.equal(await store.claim(id, null, first), true);
        assert.equal(await store.save(id, first.owner, saved), true);
        // Claim and checkpoint must not write twice to the same key in a single batch.
        assert.equal(kv.records.size, 2);
        const resumed = kvMigrationStore(kv);
        assert.deepEqual(await resumed.read(id), saved);
        assert.equal(await resumed.claim(id, saved, second), true);
        assert.equal(await resumed.save(id, second.owner, done), true);
        assert.deepEqual(await store.read(id), done);
        assert.equal(await store.read('another-upgrade'), null);
        assert.equal(await store.claim(id, done, first), false);
        await kv.put('manage@sysConfig@upload', '{}');
        assert.deepEqual(Object.keys(await readBackupSettings(kv)), ['sysConfig@upload']);
    });

    it('rejects stale claims and prevents a replaced lease holder from saving progress', async () => {
        const kv = memoryDatabase();
        const store = kvMigrationStore(kv);
        assert.equal(await store.claim(id, null, first), true);
        assert.equal(await store.claim(id, null, second), false);
        const expired = await store.read(id);
        const replacement = { ...first, owner: 'replacement' };
        assert.equal(await store.claim(id, expired, replacement), true);
        assert.equal(await store.save(id, first.owner, done), false);
        assert.equal(await store.save(id, replacement.owner, saved), true);
        assert.equal(await store.save(id, replacement.owner, done), false);
        assert.deepEqual(await store.read(id), saved);
    });

    it('rechecks ownership after a competing write and keeps a completed task terminal', async () => {
        const kv = memoryDatabase();
        const competing = kvMigrationStore({
            get: kv.get,
            async put(key, value, options) {
                const lease = JSON.parse(value);
                lease.state.owner = 'winner';
                await kv.put(key, JSON.stringify(lease), options);
            },
        });
        assert.equal(await competing.claim(id, null, first), false);
        const store = kvMigrationStore(kv);
        assert.equal(await store.save(id, 'winner', done), true);
        await kv.put(`manage@migration@${id}@checkpoint`, JSON.stringify({ owner: 'late', state: saved }));
        assert.deepEqual(await store.read(id), done);
    });
});
