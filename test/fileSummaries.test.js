import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@libsql/client';
import { Miniflare } from 'miniflare';
import { prepareDatabase } from '../deploy/common/schema.js';
import { databaseStatus, runDatabaseMigrations } from '../database/migrate.js';
import { ensureRuntimeSchema, runtimeObjects } from '../database/structure.js';
import { getDatabase } from '../functions/utils/databaseAdapter.js';
import { SqliteD1 } from '../deploy/server/sqliteD1.js';

const schema = readFileSync('database/init.sql', 'utf8');
const migration = filename => readFileSync('database/migrations/' + filename, 'utf8');
const legacySchema = schema.slice(0, schema.indexOf('CREATE TABLE IF NOT EXISTS file_directories'));

describe('SQL file summaries', () => {
    it('checks the same columns at runtime and deployment before recording a schema version', async () => {
        const sqlite = new SqliteD1(':memory:');
        try {
            sqlite.exec(schema);
            for (const table of runtimeObjects(schema).filter(object => object.type === 'table')) {
                const columns = sqlite.db.pragma('table_info(' + table.name + ')').map(column => column.name);
                assert.deepEqual(table.columns, columns, table.name);
            }
            sqlite.exec('ALTER TABLE files DROP COLUMN file_name');
            await assert.rejects(prepareDatabase(sqlite), /No compatible migration for files.file_name/);
            await assert.rejects(ensureRuntimeSchema(sqlite, schema, migration), /No compatible migration for files.file_name/);
            assert.equal(await sqlite.prepare('SELECT version FROM database_schema').first(), null);
        } finally {
            sqlite.db.close();
        }
    });

    it('upgrades populated databases and keeps incremental statistics equal to a fresh rebuild', async () => {
        const sqlite = new SqliteD1(':memory:');
        const db = getDatabase({ img_d1: sqlite });
        const ip = '192.0.2.1';
        const first = {
            TimeStamp: 1, Channel: 'S3', ChannelName: 'bucket', FileSizeBytes: 1048576,
            UploadIP: ip, UploadAddress: 'old', Label: 'None'
        };
        const second = { ...first, TimeStamp: 1800000, Directory: 'a/', UploadAddress: 'new' };
        const tables = ['file_directories', 'file_activity', 'file_usage', 'file_ips'];
        function snapshot() {
            return tables.map(table => sqlite.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
        }
        function verifyRebuild() {
            const incremental = snapshot();
            sqlite.exec('INSERT OR REPLACE INTO file_summary_state (ready) VALUES (1)');
            assert.deepEqual(snapshot(), incremental);
        }
        try {
            sqlite.exec(legacySchema);
            sqlite.exec(`
                CREATE INDEX idx_files_file_type ON files(file_type);
                CREATE INDEX idx_files_upload_ip ON files(upload_ip);
                CREATE INDEX idx_files_created_at ON files(created_at DESC);
                CREATE INDEX idx_files_tags ON files(tags);
            `);
            await db.put('one.jpg', '', { metadata: first });
            await db.put('a/two.jpg', '', { metadata: second });
            sqlite.db.prepare('INSERT INTO files(id,metadata) VALUES (?,?)').run('old/three.jpg', JSON.stringify(first));
            await db.put('chunk_tmp', '', { metadata: { status: 'pending' } });
            const baseline = await db.getFileStats();
            assert.equal(baseline.totalFiles, 3);
            await prepareDatabase(sqlite);
            assert.equal(await sqlite.prepare('SELECT ready FROM file_summary_state').first(), null);
            assert.equal(await sqlite.prepare("SELECT timestamp FROM files WHERE id='old/three.jpg'").first('timestamp'), null);
            assert.equal((await db.getFileStats()).totalFiles, 3);
            await runDatabaseMigrations({ img_d1: sqlite });
            assert.deepEqual((await db.getFileStats()).directoryStats, baseline.directoryStats);
            assert.deepEqual(await db.listUploadIPs(0, 10), [{ ip, count: 3, address: 'new' }]);
            assert.equal((await db.getFileMeta()).totalSizeMB, 3);
            const totalChanges = sqlite.db.prepare('SELECT total_changes()').pluck();
            const changes = totalChanges.get();
            await prepareDatabase(sqlite);
            await runDatabaseMigrations({ img_d1: sqlite });
            assert.equal(totalChanges.get(), changes);
            const legacy = sqlite.db.prepare("SELECT * FROM files WHERE id='old/three.jpg'").get();
            assert.equal(legacy.timestamp, 1);
            assert.equal(legacy.directory, 'old/');
            assert.equal(legacy.upload_ip, ip);
            assert.equal(legacy.metadata, JSON.stringify(first));
            assert.equal(sqlite.db.prepare("SELECT timestamp FROM files WHERE id='chunk_tmp'").get().timestamp, null);
            sqlite.exec(schema);
            assert.equal(await prepareDatabase(sqlite), 0);
            const oldIndexes = ['idx_files_file_type', 'idx_files_upload_ip', 'idx_files_created_at', 'idx_files_tags'];
            assert.ok(!sqlite.db.pragma('index_list(files)').some(index => oldIndexes.includes(index.name)));
            verifyRebuild();

            await db.updateUploadLabel('one.jpg', first, 'adult');
            assert.equal((await db.getFileStats()).typeStats.Block, 1);
            await db.moveFile('a/two.jpg', 'b/two.jpg', await db.getWithMetadata('a/two.jpg'), { ...second, Directory: 'b/' });
            assert.deepEqual((await db.queryFiles()).directories, ['b', 'old']);
            verifyRebuild();
            await db.put('b/two.jpg', '', { metadata: {
                ...second, Directory: 'b/', ChannelName: 'other', UploadIP: '', FileSizeBytes: 524288,
            } });
            assert.deepEqual(await db.listUploadIPs(0, 10), [{ ip, count: 2, address: 'old' }]);
            assert.equal((await db.getFileMeta()).totalSizeMB, 2.5);
            verifyRebuild();
            assert.equal(await db.removeFileRecord('b/two.jpg', { value: '', metadata: second }), false);
            for (const id of ['one.jpg', 'old/three.jpg', 'b/two.jpg', 'chunk_tmp']) await db.deleteFile(id);
            assert.deepEqual(snapshot(), [[], [], [], []]);
        } finally {
            sqlite.db.close();
        }
    });

    it('resumes interrupted migrations without rewriting completed batches or changing directory ownership', async () => {
        const sqlite = new SqliteD1(':memory:');
        try {
            sqlite.exec(schema);
            sqlite.exec(`
                WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1001)
                INSERT INTO files (id, metadata, value)
                SELECT 'old/' || i, json_object('TimeStamp', i), 'kept' FROM n;
                INSERT INTO files (id, timestamp, metadata) VALUES ('real/photo', 1, '{"Directory":"stale/"}');
                INSERT INTO files (id, metadata) VALUES ('chunk', '{"pending":true}');
            `);
            const env = { img_d1: sqlite, SERVER_RUNTIME: 'node' };
            const pending = await runDatabaseMigrations(env, { maxBatches: 1 });
            assert.equal(pending.status, 'pending');
            assert.equal(pending.processed, 1000);
            assert.equal(await sqlite.prepare('SELECT count(*) FROM files WHERE timestamp IS NULL').first('count(*)'), 2);
            await prepareDatabase(sqlite);
            assert.deepEqual(await databaseStatus(env), pending);
            await runDatabaseMigrations(env);
            assert.equal(await sqlite.prepare("SELECT directory FROM files WHERE id='real/photo'").first('directory'), 'real/');
            assert.equal(await sqlite.prepare("SELECT count(*) AS n FROM files WHERE directory='old/' AND value='kept'").first('n'), 1001);
            assert.equal((await databaseStatus(env)).version, '2.8.3');
        } finally {
            sqlite.db.close();
        }
    });

    it('initializes and upgrades Pages D1 on first use, including databases without a tags column', async function () {
        this.timeout(30000);
        const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['NEW', 'OLD'] });
        try {
            for (const name of ['NEW', 'OLD']) {
                const binding = await mf.getD1Database(name);
                if (name === 'OLD') {
                    const filesTable = legacySchema.match(/CREATE TABLE IF NOT EXISTS files [^;]+/)[0];
                    await binding.prepare(filesTable.replace('tags TEXT,', '')).run();
                    await binding.prepare("INSERT INTO files (id, metadata) VALUES ('folder/a', json_object('TimeStamp', 1))").run();
                }
                const env = { img_d1: binding };
                await ensureRuntimeSchema(binding, schema, migration);
                assert.equal((await databaseStatus(env)).status, 'pending');
                if (name === 'OLD') {
                    const batch = await runDatabaseMigrations(env, { maxBatches: 1 });
                    assert.equal(batch.processed, 1, 'D1 trigger writes must not inflate progress');
                }
                await runDatabaseMigrations(env);
                await ensureRuntimeSchema(binding, schema, migration);
                assert.equal((await databaseStatus(env)).status, 'ready');
                assert.equal((await getDatabase(env).getFileStats()).totalFiles, name === 'OLD' ? 1 : 0);
                if (name === 'OLD') {
                    assert.deepEqual(await binding.prepare('SELECT directory, tags FROM files').first(), { directory: 'folder/', tags: null });
                }
            }
        } finally {
            await mf.dispose();
        }
    });

    it('applies the same triggers on libSQL and rolls back the entire write on failure', async () => {
        const client = createClient({ url: ':memory:' });
        try {
            await client.executeMultiple(schema);
            await client.execute("INSERT INTO files(id,metadata,timestamp) VALUES ('a','{}',1)");
            await client.execute(`CREATE TRIGGER fail_usage BEFORE UPDATE ON file_usage
                BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
            await assert.rejects(client.execute("INSERT INTO files(id,metadata,timestamp) VALUES ('b','{}',2)"), /test rollback/);
            for (const table of ['files', 'file_directories', 'file_usage', 'file_activity']) {
                const expr = table === 'files' ? 'count(*)' : 'sum(count)';
                assert.equal((await client.execute(`SELECT ${expr} AS n FROM ${table}`)).rows[0].n, 1);
            }
        } finally {
            client.close();
        }
    });

    it('keeps unfiltered reads below a file scan and bounds write amplification on Miniflare D1', async function () {
        this.timeout(30000);
        const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
        try {
            const binding = await mf.getD1Database('DB');
            await prepareDatabase(binding);
            await runDatabaseMigrations({ img_d1: binding });
            const seed = await binding.prepare(`
                WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
                INSERT INTO files (id,metadata,timestamp,upload_ip)
                SELECT i || '.jpg', json_object('TimeStamp', i), i, '192.0.2.' || (i % 50) FROM n
            `).run();
            assert.ok(seed.meta.rows_written <= 3000 * 10);
            await binding.prepare("INSERT INTO files(id, metadata) VALUES ('old/a', json_object('TimeStamp', 1))").run();
            let reads = 0;
            const metered = {
                prepare(sql) {
                    let statement = binding.prepare(sql);
                    return {
                        bind(...params) { statement = statement.bind(...params); return this; },
                        async all() {
                            const result = await statement.all();
                            reads += result.meta.rows_read;
                            return result;
                        },
                        async first() { return (await this.all()).results[0] ?? null; },
                    };
                },
            };
            const db = getDatabase({ img_d1: metered });
            const page = await db.queryFiles({ count: 60 });
            assert.equal(page.totalCount, 3001);
            assert.equal(page.returnedCount, 60);
            assert.ok(reads < 300, `root: ${reads}`);
            reads = 0;
            const next = await db.queryFiles({ filesOnly: true, count: 61, start: 1999, from: { id: '1001.jpg', uploaded: 1001 } });
            assert.equal(next.files[0].id, '1001.jpg');
            assert.ok(reads < 100, `page: ${reads}`);
            reads = 0;
            assert.equal((await db.listUploadIPs(0, 20)).length, 20);
            assert.ok(reads < 400, `IP: ${reads}`);
            reads = 0;
            assert.equal((await db.getFileStats()).totalFiles, 3001);
            assert.equal((await db.getFileMeta()).totalCount, 3001);
            assert.ok(reads < 100, `statistics: ${reads}`);
        } finally {
            await mf.dispose();
        }
    });
});
