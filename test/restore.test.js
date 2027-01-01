import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { onRequestPost } from '../functions/api/manage/batch/restore/chunk.js';
import { getDatabase, readBackupSettings } from '../functions/utils/databaseAdapter.js';
import { prepareDatabase } from '../deploy/common/schema.js';
import { runDatabaseMigrations } from '../database/migrate.js';
import { buildExpiryMarkerKey } from '../functions/utils/database/kv/expiry.js';
import { createContext } from './helpers/context.js';
import { sqliteDatabase } from './helpers/database.js';
import { memoryDatabase } from './helpers/loadFunction.js';

async function restore(env, type, data) {
    const context = createContext('https://test/api/manage/batch/restore/chunk', {
        env, method: 'POST', body: JSON.stringify({ type, data }),
    });
    const response = await onRequestPost(context);
    await Promise.all(context.backgroundTasks);
    assert.equal(response.status, 200);
    return response.json();
}

describe('Backup restore', () => {
    it('keeps account identities but rotates their session revisions when restoring settings', async () => {
        const kv = memoryDatabase();
        const env = { img_url: kv, purgeFileCache: async () => {} };
        const saved = { auth: { user: { accounts: [{ id: 'member', revision: 'revoked' }] } } };
        for (const [key, value] of [['sysConfig@security', saved], ['manage@sysConfig@security', JSON.stringify(saved)]]) {
            const result = await restore(env, 'settings', { [key]: value });
            assert.equal(result.restoredCount, 1);
            const [account] = JSON.parse(await kv.get('manage@sysConfig@security')).auth.user.accounts;
            assert.equal(account.id, 'member');
            assert.ok(account.revision && account.revision !== 'revoked');
        }
    });

    it('restores a full page in one D1 statement and skips unchanged files on retry', async function () {
        this.timeout(30000);
        const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
        try {
            const binding = await mf.getD1Database('DB');
            await prepareDatabase(binding);
            await runDatabaseMigrations({ img_d1: binding });
            const db = getDatabase({ img_d1: binding });
            const writes = [];
            const metered = {
                prepare(sql) {
                    let statement = binding.prepare(sql);
                    return {
                        bind(...params) {
                            statement = statement.bind(...params);
                            return this;
                        },
                        async run() {
                            const result = await statement.run();
                            writes.push(result.meta.rows_written);
                            return result;
                        },
                    };
                },
            };
            const env = { img_d1: metered, purgeFileCache: async () => {} };
            const data = {};
            for (let i = 0; i < 100; i++) {
                data['相册/' + i] = { metadata: {
                    TimeStamp: i + 1, Directory: '相册/', FileName: String(i), UploadIP: '192.0.2.1',
                    Channel: 'S3', Tags: ['photo'], S3SecretAccessKey: 'removed', S3Endpoint: 'removed',
                } };
            }
            data['相册/0'] = {
                value: JSON.stringify([{ index: 0, name: '第一块' }]),
                metadata: { TimeStamp: 1, Directory: '相册/', IsChunked: true, Channel: 'Discord', Label: 'adult' },
            };
            await db.put('keep', '', { metadata: { TimeStamp: 1 } });
            await db.put('相册/0', 'old', { metadata: { TimeStamp: 2, Directory: 'other/' } });
            const success = { success: true, restoredCount: 100, failedCount: 0 };
            assert.deepEqual(await restore(env, 'files', data), success);
            assert.equal(writes.length, 1);
            assert.ok(writes[0] > 0);
            assert.deepEqual(await restore(env, 'files', data), success);
            assert.equal(writes.length, 2);
            assert.equal(writes[1], 0);
            assert.equal(await db.get('相册/0'), data['相册/0'].value);
            const { metadata } = await db.getWithMetadata('相册/1');
            assert.deepEqual(metadata.Tags, ['photo']);
            assert.equal(metadata.S3SecretAccessKey, undefined);
            assert.equal(metadata.S3Endpoint, undefined);
            assert.equal((await db.getFileStats()).totalFiles, 101);
            const page = await db.queryFiles({ accessStatus: 'blocked', withDirectoryCounts: true });
            assert.deepEqual(page.directoryCounts, { '相册': 1 });
            assert.equal((await db.listUploadIPs(0, 1))[0].count, 99);

            const settings = { 'sysConfig@page': { title: 'test' }, 'manage@custom': 'text' };
            assert.deepEqual(await restore(env, 'settings', settings), { ...success, restoredCount: 2 });
            assert.equal(writes.length, 3);
            assert.deepEqual({ ...await readBackupSettings(db) }, { 'sysConfig@page': { title: 'test' }, custom: 'text' });
        } finally {
            await mf.dispose();
        }
    });

    it('isolates a rejected record, preserves the original key and restores large values', async () => {
        const { sqlite, db } = await sqliteDatabase();
        try {
            const env = { img_d1: sqlite };
            sqlite.exec(`CREATE TRIGGER reject_setting BEFORE INSERT ON settings
                WHEN NEW.key = 'manage@bad' BEGIN SELECT RAISE(ABORT, 'rejected'); END`);
            const large = '图'.repeat(180000);
            const result = await restore(env, 'settings', { left: '1', bad: '2', right: '3', large });
            assert.deepEqual(result, {
                success: true, restoredCount: 3, failedCount: 1, errors: [{ key: 'bad', error: 'rejected' }],
            });
            assert.equal(await db.get('manage@left'), '1');
            assert.equal(await db.get('manage@right'), '3');
            assert.equal(await db.get('manage@bad'), null);
            assert.equal(await db.get('manage@large'), large);
        } finally {
            sqlite.db.close();
        }
    });

    it('reports every failure without splitting a rate-limited batch or returning more than ten errors', async () => {
        let attempts = 0;
        const env = { img_d1: {
            prepare() {
                attempts++;
                throw new Error('D1_ERROR: exceeded daily rows written limit');
            },
        } };
        const data = Object.fromEntries(Array.from({ length: 201 }, (_, i) => ['key-' + i, 'text']));
        const result = await restore(env, 'settings', data);
        assert.equal(attempts, 1);
        assert.equal(result.restoredCount, 0);
        assert.equal(result.failedCount, 201);
        assert.equal(result.errors.length, 10);
    });

    it('retains KV expiry markers and per-key errors', async () => {
        const kv = memoryDatabase();
        const put = kv.put.bind(kv);
        kv.put = async (key, ...args) => {
            if (key === 'bad') throw new Error('rejected');
            return put(key, ...args);
        };
        const ExpiresAt = Date.now() + 3600000;
        const item = { metadata: { TimeStamp: 1, ExpiresAt } };
        const purges = [];
        const env = { img_url: kv, purgeFileCache: async ids => purges.push(ids) };
        const result = await restore(env, 'files', { bad: item, good: item });
        assert.deepEqual(purges, [['good']]);
        await restore(env, 'settings', { 'sysConfig@security': { access: { whiteListMode: true } } });
        assert.deepEqual(purges, [['good'], undefined]);
        assert.deepEqual(result, {
            success: true, restoredCount: 1, failedCount: 1, errors: [{ key: 'bad', error: 'rejected' }],
        });
        assert.ok(kv.records.has(buildExpiryMarkerKey(ExpiresAt, 'good')));
        assert.deepEqual((await kv.getWithMetadata('good')).metadata, item.metadata);
    });
});
