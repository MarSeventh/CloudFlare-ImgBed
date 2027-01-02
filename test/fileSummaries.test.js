import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@libsql/client';
import { Miniflare } from 'miniflare';
import { prepareDatabase } from '../deploy/common/schema.js';
import { createRemoteD1 } from '../deploy/common/remoteD1.js';
import { d1Response } from './helpers/database.js';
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
            assert.equal((await databaseStatus({ img_d1: sqlite })).version, null);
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
        const tables = ['file_directories', 'file_activity', 'file_usage', 'file_ips', 'file_status_counts'];
        function snapshot() {
            return tables.map(table => sqlite.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
        }
        function verifyRebuild() {
            const incremental = snapshot();
            sqlite.exec(`
                INSERT OR REPLACE INTO file_summary_state (ready) VALUES (1);
                UPDATE file_summary_state SET status_ready = 1 WHERE ready = 1;
            `);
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
            assert.equal((await runDatabaseMigrations({ img_d1: sqlite }, { maxBatches: 4 })).status, 'ready');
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
            assert.deepEqual(snapshot(), tables.map(() => []));
        } finally {
            sqlite.db.close();
        }
    });

    it('upgrades 2.8.3 counters from activity and tracks moderation without replaying the file backfill', async () => {
        const sqlite = new SqliteD1(':memory:');
        const env = { img_d1: sqlite };
        const db = getDatabase(env);
        const range = { startDate: '2026-12-01', endDate: '2026-12-07' };
        try {
            sqlite.exec(schema);
            sqlite.exec(`
                DROP TRIGGER initialize_file_status;
                DROP TRIGGER apply_file_status_delta;
                DROP TABLE file_status_counts;
                ALTER TABLE file_summary_state DROP COLUMN status_ready;
                INSERT INTO database_schema VALUES ('2.8.3');
                INSERT INTO database_migrations VALUES ('fileQueries', '{"status":"ready","version":"2.8.3","processed":71}');
            `);
            const metadata = { TimeStamp: 1000, Channel: 'S3', Label: 'adult' };
            await db.put('photo', '', { metadata });
            await ensureRuntimeSchema(sqlite, schema, migration);
            assert.equal((await databaseStatus(env)).task, 'fileStatus');
            assert.deepEqual({ ...(await db.getFileStats(range)).typeStats }, { Block: 1 });
            await db.put('second', '', { metadata: { ...metadata, ListType: 'White' } });
            await db.put('third', '', { metadata: { ...metadata, Label: 'normal' } });
            assert.equal((await runDatabaseMigrations(env)).status, 'ready');
            assert.equal((await sqlite.prepare("SELECT json_extract(state, '$.processed') AS n FROM database_migrations WHERE id='fileQueries'").first()).n, 71);
            const info = await db.getFileStats(range);
            assert.equal(info.totalFiles, 3);
            assert.equal(info.uploadTrend.total.reduce((sum, value) => sum + value), 0);
            assert.deepEqual({ ...info.typeStats }, { Block: 1, White: 1, None: 1 });
            assert.deepEqual(sqlite.db.prepare('SELECT type FROM file_status_counts ORDER BY type').pluck().all(), ['Block', 'White']);
            await db.updateUploadLabel('photo', metadata, 'normal');
            await db.deleteFile('second');
            assert.deepEqual({ ...(await db.getFileStats(range)).typeStats }, { None: 2 });
            assert.equal(sqlite.db.prepare('SELECT COUNT(*) FROM file_status_counts').pluck().get(), 0);
        } finally {
            sqlite.db.close();
        }
    });

    it('backfills only summarized files on 2.8.3-1 and tracks access changes, moves and deletes', async () => {
        const sqlite = new SqliteD1(':memory:');
        const db = getDatabase({ img_d1: sqlite });
        const photo = { TimeStamp: 2, Directory: 'a/', Label: 'adult' };
        const counts = () => sqlite.db.prepare(
            'SELECT directory, count, blocked_count FROM file_directories ORDER BY directory'
        ).raw().all();
        try {
            sqlite.exec(schema);
            await db.put('root', '', { metadata: { TimeStamp: 1, ListType: 'Block' } });
            await db.put('a/photo', '', { metadata: photo });
            await db.put('a/white', '', { metadata: { ...photo, ListType: 'White' } });
            sqlite.exec(`
                INSERT INTO files(id, metadata) VALUES ('a/old', '{"TimeStamp":3,"Label":"adult"}');
                DROP TRIGGER apply_file_delta;
                DROP TRIGGER initialize_file_summaries;
                DROP INDEX idx_files_blocked_time;
                DROP INDEX idx_files_blocked_directory;
                ALTER TABLE file_directories DROP COLUMN blocked_count;
                CREATE TRIGGER apply_file_delta INSTEAD OF INSERT ON file_delta
                BEGIN
                    INSERT INTO file_directories VALUES (NEW.folder, NEW.delta);
                END;
                INSERT INTO database_schema VALUES ('2.8.3'), ('2.8.3-1');
            `);
            await ensureRuntimeSchema(sqlite, schema, migration);
            assert.deepEqual(counts(), [['', 1, 1], ['a/', 2, 1]]);
            assert.equal(await prepareDatabase(sqlite), 0);
            assert.equal((await db.queryFiles({ accessStatus: 'blocked', countOnly: true })).totalCount, 3);

            await db.updateUploadLabel('a/photo', photo, 'normal');
            assert.deepEqual(counts(), [['', 1, 1], ['a/', 2, 0]]);
            const white = await db.getWithMetadata('a/white');
            await db.updateFileMetadata('a/white', white, { ...white.metadata, ListType: 'None' });
            assert.deepEqual(counts(), [['', 1, 1], ['a/', 2, 1]]);
            const blocked = await db.getWithMetadata('a/white');
            await db.moveFile('a/white', 'b/photo', blocked, { ...blocked.metadata, Directory: 'b/' });
            assert.deepEqual(counts(), [['', 1, 1], ['a/', 1, 0], ['b/', 1, 1]]);
            await db.deleteFile('b/photo');
            assert.deepEqual(counts(), [['', 1, 1], ['a/', 1, 0]]);
            const incremental = counts();
            sqlite.exec('INSERT OR REPLACE INTO file_summary_state (ready) VALUES (1)');
            assert.deepEqual(counts(), incremental);
        } finally {
            sqlite.db.close();
        }
    });

    it('replaces the channel index on 2.8.3-2 without rebuilding file usage', async () => {
        const sqlite = new SqliteD1(':memory:');
        try {
            sqlite.exec(schema);
            sqlite.exec(`
                DROP INDEX idx_files_channel_time;
                CREATE INDEX idx_files_channel ON files(channel);
                INSERT INTO database_schema VALUES ('2.8.3'), ('2.8.3-1'), ('2.8.3-2');
                INSERT INTO files(id, metadata) VALUES ('old', '{"TimeStamp":1,"Channel":"S3","ChannelName":"photos"}');
            `);
            await ensureRuntimeSchema(sqlite, schema, migration);
            const indexes = sqlite.db.pragma('index_list(files)').map(index => index.name);
            assert.ok(indexes.includes('idx_files_channel_time'));
            assert.ok(!indexes.includes('idx_files_channel'));
            assert.equal(await prepareDatabase(sqlite), 0);
            const usage = await sqlite.prepare("SELECT count FROM file_usage WHERE kind='S3' AND name='photos'").first();
            assert.equal(usage.count, 1);
        } finally {
            sqlite.db.close();
        }
    });

    it('keeps upload rankings correct during an interrupted IP backfill, moves and deletes', async () => {
        const sqlite = new SqliteD1(':memory:');
        const env = { img_d1: sqlite };
        const db = getDatabase(env);
        try {
            sqlite.exec(schema);
            sqlite.exec(`
                WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
                INSERT INTO files(id, metadata, timestamp, upload_ip)
                SELECT 'photo-' || i, '{}', i, printf('2001:db8::%x', i) FROM n;
                DROP TRIGGER apply_file_ip_delta;
                DROP TRIGGER initialize_file_summaries;
                DROP TRIGGER apply_file_delta;
                CREATE TRIGGER apply_file_delta INSTEAD OF INSERT ON file_delta
                BEGIN
                    INSERT INTO file_ips SELECT NEW.ip, NEW.delta WHERE NEW.ip <> '';
                END;
                CREATE TEMP TABLE seeded AS SELECT ip, count FROM file_ips;
                DROP TABLE file_ips;
                CREATE TABLE file_ips (ip TEXT PRIMARY KEY, count INTEGER NOT NULL) WITHOUT ROWID;
                INSERT INTO file_ips SELECT ip, count FROM seeded;
                DROP TABLE seeded;
                INSERT INTO file_ips VALUES ('orphan', 1);
                INSERT INTO database_schema VALUES ('2.8.3');
                INSERT INTO database_migrations VALUES ('fileQueries', '{"status":"ready","version":"2.8.3"}');
            `);
            // Older triggers insert exactly two columns. An interrupted deployment must not
            // send ALTER TABLE separately and leave uploads broken until the next deploy.
            let interrupted = true;
            const remote = createRemoteD1({
                CF_ACCOUNT_ID: 'account', CF_D1_DATABASE_ID: 'database', CF_API_TOKEN: 'test-token'
            }, async (_, options) => {
                const payload = JSON.parse(options.body);
                if (interrupted && payload.batch) return new Response(null, { status: 503 });
                return d1Response(sqlite, payload);
            });
            await assert.rejects(prepareDatabase(remote), /Database unavailable/);
            sqlite.exec("INSERT INTO files(id, metadata, timestamp, upload_ip) VALUES ('extra','{}',1,'192.0.2.2')");
            interrupted = false;
            await prepareDatabase(remote);
            const ip = '192.0.2.1';
            const metadata = { TimeStamp: 999, UploadIP: ip };
            await db.put('b', '', { metadata: { ...metadata, UploadAddress: 'second' } });
            await db.put('a', '', { metadata: { ...metadata, UploadAddress: 'first' } });
            const expected = [{ ip, count: 2, address: 'first' }, { ip: '2001:db8::1f5', count: 1, address: '未知' }];
            assert.deepEqual(await db.listUploadIPs(0, 2), expected);
            const progress = await runDatabaseMigrations(env, { maxBatches: 2 });
            assert.equal(progress.task, 'uploadIPs');
            assert.equal(progress.processed, 500);
            assert.deepEqual(await db.listUploadIPs(0, 2), expected);
            await db.deleteFile('photo-1');
            await prepareDatabase(sqlite);
            assert.equal((await runDatabaseMigrations(env)).status, 'ready');
            assert.equal(sqlite.db.prepare('SELECT count(*) FROM file_ips WHERE latest_id IS NULL').pluck().get(), 0);
            assert.deepEqual(await db.listUploadIPs(0, 2), expected);
            sqlite.exec("UPDATE files SET id = 'c' WHERE id = 'a'");
            assert.deepEqual(await db.listUploadIPs(0, 1), [{ ip, count: 2, address: 'second' }]);
            await db.deleteFile('b');
            assert.deepEqual(await db.listUploadIPs(0, 1), [{ ip, count: 1, address: 'first' }]);
            sqlite.exec("UPDATE files SET upload_address = 'changed' WHERE id = 'c'");
            assert.deepEqual(await db.listUploadIPs(0, 1), [{ ip, count: 1, address: 'changed' }]);
            await db.deleteFile('c');
            assert.deepEqual(await db.listUploadIPs(0, 1), expected.slice(1));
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
            assert.deepEqual(await databaseStatus(env), { ...pending, version: '2.8.3-3' });
            await runDatabaseMigrations(env);
            assert.equal(await sqlite.prepare("SELECT directory FROM files WHERE id='real/photo'").first('directory'), 'real/');
            assert.equal(await sqlite.prepare("SELECT count(*) AS n FROM files WHERE directory='old/' AND value='kept'").first('n'), 1001);
            assert.equal((await databaseStatus(env)).version, '2.8.3-3');
            assert.equal(await sqlite.prepare(
                "SELECT json_extract(state, '$.version') AS version FROM database_migrations WHERE id='uploadIPs'"
            ).first('version'), '2.8.3-1');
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

    it('bounds list reads, access filtering and upload writes on Miniflare D1', async function () {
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
            // Maintaining the IP ranking index costs one extra write per IP-bearing upload.
            assert.ok(seed.meta.rows_written <= 3000 * 11, `writes: ${seed.meta.rows_written}`);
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
            assert.ok(reads < 100, `IP: ${reads}`);
            reads = 0;
            assert.equal((await db.listFilesByIP('192.0.2.1', 0, 20, 'asc')).files.length, 20);
            assert.ok(reads < 30, `IP files: ${reads}`);
            reads = 0;
            assert.equal((await db.getFileStats()).totalFiles, 3001);
            assert.equal((await db.getFileMeta()).totalCount, 3001);
            assert.ok(reads < 100, `statistics: ${reads}`);

            reads = 0;
            assert.equal((await db.queryFiles({ accessStatus: 'blocked' })).totalCount, 0);
            assert.ok(reads < 10, `no blocked files: ${reads}`);
            reads = 0;
            assert.equal((await db.queryFiles({ accessStatus: 'normal', count: 60 })).returnedCount, 60);
            assert.ok(reads < 100, `normal page: ${reads}`);

            // A single old match must be cheap in both the folder and global time indexes.
            await binding.prepare("UPDATE files SET list_type = 'Block' WHERE id = '1.jpg'").run();
            for (const includeSubdirFiles of [false, true]) {
                reads = 0;
                const rare = await db.queryFiles({ accessStatus: 'blocked', includeSubdirFiles });
                assert.deepEqual(rare.files.map(file => file.id), ['1.jpg']);
                assert.ok(reads < 10, `rare blocked file: ${reads}`);
            }
            await binding.prepare("UPDATE files SET list_type = NULL WHERE id = '1.jpg'").run();

            // A narrow chart range must not read every historical 15-minute activity bucket.
            const archive = await binding.prepare(`
                WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
                INSERT INTO files (id, metadata, timestamp, channel, label)
                SELECT 'archive-' || i, '{}', i * 900000, 'S3', 'adult' FROM n
            `).run();
            assert.ok(archive.meta.rows_written <= 3000 * 11, `blocked writes without IP: ${archive.meta.rows_written}`);
            const start = Date.parse('2026-12-28T00:00:00+05:45');
            await binding.prepare(`
                INSERT INTO files (id, metadata, timestamp, channel)
                VALUES ('before', '{}', ?, 'S3'), ('first', '{}', ?, 'TelegramNew'),
                       ('last', '{}', ?, 'TelegramNew'), ('after', '{}', ?, 'S3')
            `).bind(start - 1, start, start + 86400000 - 1, start + 86400000).run();
            for (const accessStatus of ['normal', 'blocked']) {
                const expected = accessStatus === 'blocked' ? 3000 : 3005;
                reads = 0;
                assert.equal((await db.queryFiles({ accessStatus, countOnly: true })).totalCount, expected);
                assert.ok(reads < 10, `${accessStatus} count: ${reads}`);
                for (const includeSubdirFiles of [false, true]) {
                    reads = 0;
                    const filtered = await db.queryFiles({ accessStatus, includeSubdirFiles, count: 60 });
                    assert.equal(filtered.totalCount, expected);
                    assert.equal(filtered.returnedCount, 60);
                    // The ordinary time index skips the contiguous run of 3000 blocked uploads once.
                    const budget = accessStatus === 'blocked' ? 100 : 3100;
                    assert.ok(reads < budget, `${accessStatus} recursive=${includeSubdirFiles}: ${reads}`);
                }
            }
            const range = { startDate: '2026-12-28', endDate: '2026-12-28', timezoneOffset: -345 };
            reads = 0;
            const overview = await db.getFileStats(range);
            const overviewReads = reads;
            assert.equal(overview.totalFiles, 6005);
            assert.deepEqual({ ...overview.channelStats }, { Telegraph: 3001, S3: 3002, Telegram: 2 });
            assert.deepEqual({ ...overview.typeStats }, { None: 3005, Block: 3000 });
            assert.deepEqual(overview.uploadTrend.total, [2]);
            assert.deepEqual(overview.uploadTrend.groupBy.channel.series, [{ name: 'Telegram', total: 2, data: [2] }]);
            reads = 0;
            const chart = await db.getFileStats({ ...range, trendOnly: true });
            assert.deepEqual(chart.uploadTrend, overview.uploadTrend);
            assert.ok(reads < 30, `chart: ${reads}`);
            assert.ok(overviewReads < 100, `overview: ${overviewReads}, chart: ${reads}`);

            // A rare substring needs one scan. A channel page should read only the page and its usage row.
            await binding.prepare("UPDATE files SET file_name = '100%.jpg' WHERE id = '1.jpg'").run();
            const expanded = { includeSubdirFiles: true, includeDirectories: false, count: 60 };
            reads = 0;
            const rare = await db.queryFiles({ ...expanded, search: '%' });
            assert.deepEqual(rare.files.map(file => file.id), ['1.jpg']);
            assert.equal(rare.totalCount, 1);
            assert.ok(reads < 6100, `literal search: ${reads}`);

            await binding.prepare("UPDATE files SET channel_name = 'photos' WHERE channel = 'S3'").run();
            const channel = { ...expanded, channelName: ['S3:photos'] };
            reads = 0;
            const selected = await db.queryFiles(channel);
            assert.equal(selected.totalCount, 3002);
            assert.equal(selected.returnedCount, 60);
            assert.equal(selected.files.length, 60);
            assert.ok(reads < 100, `channel: ${reads}`);
            reads = 0;
            const combined = await db.queryFiles({ ...channel, search: '%' });
            assert.equal(combined.totalCount, 0);
            assert.ok(reads < 3100, `channel with search: ${reads}`);
        } finally {
            await mf.dispose();
        }
    });
});
