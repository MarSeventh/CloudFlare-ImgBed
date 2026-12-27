import assert from 'node:assert/strict';
import { sqliteDatabase } from './helpers/database.js';
import { loadFunction } from './helpers/loadFunction.js';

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
