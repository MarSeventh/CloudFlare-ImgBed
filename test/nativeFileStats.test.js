import assert from 'node:assert/strict';
import { sqliteDatabase } from './helpers/database.js';
import { loadFunction } from './helpers/loadFunction.js';
import { managementFixture } from './helpers/management.js';
import { createContext } from './helpers/context.js';

describe('native file statistics', () => {
    let sqlite, db, context;
    beforeEach(async () => {
        ({ sqlite, db } = await sqliteDatabase());
        context = { env: { img_d1: sqlite } };
    });
    afterEach(() => sqlite.db.close());

    it('distinguishes an empty database from a failed query', async () => {
        await db.put('chunk_1', '', { metadata: {} });
        const info = await db.getFileStats();
        assert.equal(info.totalFiles, 0);
        assert.deepEqual(info.uploadTrend.labels, []);
        sqlite.prepare = () => { throw new Error('unavailable'); };
        await assert.rejects(db.getFileStats(), /unavailable/);
    });

    it('includes legacy rows, groups quotas by channel type and name, and strips secrets', async () => {
        sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)').run('old/sub/file', JSON.stringify({
            TimeStamp: 1, FileSize: '1.25', Channel: 'TelegramNew', ChannelName: 'same',
            Label: 'adult', TgBotToken: 'hidden',
        }));
        await db.put('chunk_real.png', '', { metadata: {
            TimeStamp: 2, FileSize: '2.13', FileSizeBytes: 2228224, Channel: 'S3', ChannelName: 'same',
            Label: 'adult', ListType: 'White',
        } });
        await db.put('last', '', { metadata: { TimeStamp: 3, FileSize: '1', S3SecretAccessKey: 'hidden' } });
        const info = await db.getFileStats();
        assert.equal(info.totalFiles, 3);
        assert.equal(info.oldestFile.id, 'old/sub/file');
        assert.equal(info.oldestFile.metadata.TgBotToken, undefined);
        assert.equal(info.newestFile.id, 'last');
        assert.equal(info.newestFile.metadata.S3SecretAccessKey, undefined);
        assert.deepEqual({ ...info.channelStats }, { Telegram: 1, S3: 1, Telegraph: 1 });
        assert.deepEqual({ ...info.directoryStats }, { 'old/sub/': 1, '/': 2 });
        assert.deepEqual({ ...info.typeStats }, { Block: 1, White: 1, None: 1 });
        assert.deepEqual(await db.listDirectories(), ['old/sub/']);
        const meta = await db.getFileMeta();
        assert.equal(meta.totalCount, 3);
        assert.equal(meta.totalSizeMB, 4.38);
        assert.deepEqual({ ...meta.channelStats }, {
            'TelegramNew:same': { usedMB: 1.25, fileCount: 1 },
            'S3:same': { usedMB: 2.125, fileCount: 1 },
        });
        const s3 = await db.getFileMeta({ channels: ['S3'] });
        assert.equal(s3.totalCount, 1);
        assert.equal(s3.channelStats['S3:same'].usedMB, 2.125);
        const legacy = await db.getFileMeta({ channels: ['TelegramNew'] });
        assert.equal(legacy.channelStats['TelegramNew:same'].usedMB, 1.25);
    });

    it('matches KV filtering and totals before and after SQL summary initialization', async () => {
        const fixture = await managementFixture();
        const kv = fixture.mocks.getDatabase();
        const files = [
            { id: 'manual', metadata: { TimeStamp: 4, ListType: 'Block', Label: 'everyone' } },
            { id: 'review', metadata: { TimeStamp: 3, Label: 'adult' } },
            { id: 'allowed', metadata: { TimeStamp: 2, ListType: 'White', Label: 'adult' } },
            { id: 'normal', metadata: { TimeStamp: 1 } },
        ];
        await fixture.seed(files);
        sqlite.exec('DELETE FROM file_summary_state');
        for (const { id, metadata } of files) await db.put(id, '', { metadata });

        async function check(adapter) {
            const stats = await adapter.getFileStats();
            assert.deepEqual({ ...stats.typeStats }, { Block: 2, White: 1, None: 1 });
            const blocked = await adapter.queryFiles({ accessStatus: 'blocked' });
            assert.deepEqual(blocked.files.map(file => file.id), ['manual', 'review']);
        }
        await check(kv);
        await check(db);
        sqlite.exec('INSERT INTO file_summary_state (ready) VALUES (1)');
        await check(db);
        sqlite.exec('UPDATE file_summary_state SET status_ready = 1');
        await check(db);
    });

    it('uses local date boundaries and excludes the partial final bucket overflow only from trends', async () => {
        const start = Date.parse('2026-03-01T00:00:00+08:00');
        const end = Date.parse('2026-03-10T00:00:00+08:00');
        for (const time of [start - 1, start, start + 1, end - 1, end]) {
            await db.put(String(time), '', { metadata: { Channel: 'S3', TimeStamp: time } });
        }
        const info = await db.getFileStats({
            startDate: '2026-03-01', endDate: '2026-03-09', maxPoints: 7, timezoneOffset: -480,
        });
        assert.equal(info.totalFiles, 5);
        assert.equal(info.channelStats.S3, 5);
        assert.deepEqual(info.uploadTrend.total, [2, 0, 0, 0, 1]);
        assert.equal(info.uploadTrend.groupBy.channelName.series[0].name, 'S3');
    });

    it('reads only the activity range for date changes and respects sub-quarter-hour offsets', async () => {
        const start = Date.parse('2026-03-01T00:00:00+05:45');
        for (const delta of [-60000, -1, 0, 60000, 86399999, 86400000]) {
            await db.put(String(delta), '', { metadata: { Channel: 'S3', TimeStamp: start + delta } });
        }
        const options = { startDate: '2026-03-01', endDate: '2026-03-01', timezoneOffset: -345 };
        const { uploadTrend } = await db.getFileStats(options);
        assert.deepEqual(uploadTrend.total, [3]);
        const queries = [];
        const prepare = sqlite.prepare.bind(sqlite);
        sqlite.prepare = sql => {
            queries.push(sql);
            return prepare(sql);
        };
        const trend = await db.getFileStats({ ...options, trendOnly: true });
        assert.deepEqual(trend, { success: true, uploadTrend });
        assert.equal(queries.length, 1);
        assert.match(queries[0], /FROM file_activity WHERE slot >= \? AND slot < \?/);

        const exact = await db.getFileStats({ ...options, timezoneOffset: -346, trendOnly: true });
        assert.deepEqual(exact.uploadTrend.total, [4]);
        assert.match(queries.at(-1), /FROM files/);
    });

    it('keeps reporting live totals until the SQL summaries are ready', async () => {
        await db.put('photos/a.jpg', '', { metadata: {
            Directory: 'photos/', Channel: 'S3', ChannelName: 'backup', TimeStamp: 1, FileSizeBytes: 524288,
        } });
        sqlite.exec('DELETE FROM file_summary_state; DELETE FROM file_directories; DELETE FROM file_activity; DELETE FROM file_usage;');
        const before = await db.getFileStats();
        assert.equal(before.totalFiles, 1);
        assert.equal(before.directoryStats['photos/'], 1);
        const usage = await db.getFileMeta({ channels: ['S3'] });
        assert.equal(usage.channelStats['S3:backup'].usedMB, 0.5);
        sqlite.exec('INSERT INTO file_summary_state (ready) VALUES (1)');
        const after = await db.getFileStats();
        assert.deepEqual(after.uploadTrend, before.uploadTrend);
        assert.deepEqual(after.directoryStats, before.directoryStats);
        assert.deepEqual((await db.getFileMeta()).channelStats, usage.channelStats);
    });

    it('serves trend-only requests from a KV snapshot without replacing missing data with zeroes', async () => {
        const fixture = await managementFixture();
        const route = await loadFunction('functions/api/manage/list.js', fixture.mocks);
        await fixture.seed([{ id: 'image.png', metadata: { TimeStamp: Date.parse('2026-03-01'), Channel: 'S3' } }]);
        const url = 'https://test/api/manage/list?action=info&trendOnly=true&trendStartDate=2026-03-01&trendEndDate=2026-03-02';
        const response = await route.onRequest(createContext(url));
        const data = await response.json();
        assert.deepEqual(data.uploadTrend.total, [1, 0]);
        assert.equal(data.totalFiles, undefined);
        assert.equal(data.directoryStats, undefined);
        await fixture.db.delete('manage@index_0');
        await fixture.db.delete('image.png');
        assert.equal((await route.onRequest(createContext(url))).status, 503);
    });

    it('checks all quota limits with one query and accepts older KV statistics', async () => {
        let reads = 0;
        let enabled = false;
        const { fetchUploadConfig } = await loadFunction('functions/utils/sysConfig.js', {
            getDatabase: () => db,
            getUploadConfig: () => Object.fromEntries(
                ['telegram', 'cfr2', 's3', 'discord', 'huggingface', 'webdav'].map(type => [type, {
                    channels: [
                        { enabled: true, name: type === 'webdav' ? 'legacy' : 'shared', quota: { enabled, limitGB: 1 } },
                        ...(type === 'huggingface' ? [{ enabled: true, name: 'bucket', storageType: 'bucket', quota: { enabled, limitGB: 1 } }] : []),
                    ],
                }])
            ),
            getIndexMeta: (_, { channels }) => {
                assert.deepEqual(channels, ['CloudflareR2', 'S3', 'HuggingFace', 'WebDAV']);
                reads++;
                return { success: true, channelStats: {
                    'CloudflareR2:shared': { usedMB: 1024 },
                    'S3:shared': { usedMB: 10 },
                    'HuggingFace:shared': { usedMB: 1024 },
                    'HuggingFace:bucket': { usedMB: 1024 },
                    legacy: { usedMB: 1024 },
                } };
            },
        });
        await fetchUploadConfig(context.env, context);
        assert.equal(reads, 0);
        enabled = true;
        const channels = await fetchUploadConfig(context.env, context);
        assert.equal(reads, 1);
        assert.equal(channels.cfr2.channels.length, 0);
        assert.equal(channels.s3.channels.length, 1);
        assert.equal(channels.webdav.channels.length, 0);
        assert.deepEqual(channels.huggingface.channels.map(c => c.name), ['shared']);
    });
});
