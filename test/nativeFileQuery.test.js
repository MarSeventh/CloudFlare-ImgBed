import assert from 'node:assert/strict';
import { sqliteDatabase } from './helpers/database.js';
import { queryIndexFiles } from '../functions/utils/database/queryIndexFiles.js';

describe('native file queries', () => {
    let sqlite, db;
    beforeEach(async () => {
        ({ sqlite, db } = await sqliteDatabase());
    });
    afterEach(() => sqlite.db.close());

    it('matches the KV list, filters and counts for current and legacy records', async () => {
        const dir = 'Case_%' + '相册'.repeat(12) + '/';
        const files = [
            { id: 'root', metadata: { TimeStamp: 1 } },
            { id: dir + 'a', metadata: {
                TimeStamp: 8, Directory: dir, FileName: 'Été.jpg', FileType: ' IMAGE/jpeg; charset=binary',
                Channel: 'S3', ChannelName: 'default', ListType: 'White', Label: 'adult', Tags: ['旅行', 'été', 'A']
            } },
            { id: dir + 'sub/b', metadata: {
                TimeStamp: 7, Directory: dir + 'sub/', FileType: 'audio/mpeg', Label: 'adult',
                Channel: 'Discord', ChannelName: 'default', Tags: ['旅行', 'b']
            } },
            { id: dir + 'sub/nested/c', metadata: { TimeStamp: 6, FileType: 'video/mp4', ListType: 'Block' } },
            { id: dir.toLowerCase() + 'd', metadata: { TimeStamp: 5, Label: 'teen' } },
            { id: 'chunk_files/e', metadata: { TimeStamp: 4, Label: 'everyone' } },
            { id: dir + 'old', metadata: { TimeStamp: 3, FileName: 'legacy.jpg', Channel: 'R2' } }
        ];
        for (const { id, metadata } of files.slice(0, -1)) await db.put(id, '', { metadata });
        const old = files.at(-1);
        sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)').run(old.id, JSON.stringify(old.metadata));
        await db.put('chunk_tmp', 'partial', { metadata: {} });
        files.sort((a, b) => b.metadata.TimeStamp - a.metadata.TimeStamp);

        for (const options of [
            {}, { directory: dir }, { directory: dir.slice(0, -1), countOnly: true },
            { directory: dir, includeSubdirFiles: true, start: 1, count: 2 },
            { directory: dir + 'sub/' }, { directory: 'missing/' }, { search: 'LEGACY' },
            { search: 'été', withDirectoryCounts: true }, { search: 'été', directory: dir, countOnly: true, channel: 'S3' },
            { directory: dir, withDirectoryCounts: true, fileType: ['audio', 'video'] },
            { search: '%', includeTags: ['a', '旅行'], excludeTags: ['b'] },
            { excludeTags: ['ÉTÉ'], includeSubdirFiles: true }, { includeTags: ['旅行', '旅行'] },
            { channel: ['s3', 'discord'], channelName: 'S3:default', fileType: 'image', accessStatus: 'normal' },
            { channelName: 'default', accessStatus: 'blocked', label: 'adult' },
            { listType: 'None', label: ['normal', 'teen'], fileType: ['other', 'video'] },
            { fileType: ['audio', 'video'], includeSubdirFiles: true }
        ]) {
            const actual = await db.queryFiles(options);
            const expected = queryIndexFiles(files, options, { indexLastUpdated: actual.indexLastUpdated });
            assert.deepEqual(actual, expected, JSON.stringify(options));
            if (!options.countOnly) {
                const next = await db.queryFiles({ ...options, filesOnly: true });
                assert.deepEqual(next.files, expected.files, JSON.stringify(options));
                assert.equal(next.directories, undefined);
                assert.equal(next.totalCount, undefined);
            }
        }
    });

    it('counts expanded results across page boundaries, legacy rows and combined filters', async () => {
        const channel = { Channel: 'TelegramNew', ChannelName: 'Telegram_env' };
        const expanded = { includeSubdirFiles: true, includeDirectories: false, count: 1 };
        const selected = { ...expanded, channelName: ['TelegramNew:Telegram_env'] };
        sqlite.exec('DELETE FROM file_summary_state');
        sqlite.db.prepare('INSERT INTO files(id, metadata) VALUES (?, ?)').run('sub/old', JSON.stringify({
            ...channel, TimeStamp: 1, FileName: '100%.jpg'
        }));
        await db.put('sub/100%.png', '', { metadata: { ...channel, TimeStamp: 2, Directory: 'sub/' } });
        await db.put('root', '', { metadata: { ...channel, TimeStamp: 3 } });
        await db.put('other', '', { metadata: { ...channel, Channel: 'S3', TimeStamp: 4 } });
        for (const ready of [false, true]) {
            if (ready) sqlite.exec('INSERT INTO file_summary_state (ready) VALUES (1)');
            const page = await db.queryFiles(selected);
            assert.equal(page.totalCount, 3);
            assert.deepEqual(page.files.map(file => file.id), ['root']);
            assert.equal(page.directories, undefined);
            assert.equal((await db.queryFiles({ ...selected, countOnly: true })).totalCount, 3);
            assert.equal((await db.queryFiles({ ...selected, directory: 'sub/' })).totalCount, 2);
            assert.equal((await db.queryFiles({ ...selected, search: '%' })).totalCount, 2);
            assert.equal((await db.queryFiles({ ...selected, count: 3 })).returnedCount, 3);
            assert.equal((await db.queryFiles({ ...expanded, channelName: 'Telegram_env' })).totalCount, 4);
            const multi = await db.queryFiles({ ...expanded, channelName: ['TelegramNew:Telegram_env', 'S3:Telegram_env'] });
            assert.equal(multi.totalCount, 4);
            const more = await db.queryFiles({ ...selected, filesOnly: true, count: 2, from: { id: 'sub/100%.png', uploaded: 2 } });
            assert.deepEqual(more.files.map(file => file.id), ['sub/100%.png', 'sub/old']);
            assert.equal(more.totalCount, undefined);
        }
    });

    it('orders folders by the latest matching file before and after enabling access summaries', async () => {
        const files = [
            { id: 'a/new', metadata: { TimeStamp: 8, Directory: 'a/', Label: 'adult' } },
            { id: 'b/white', metadata: { TimeStamp: 7, Directory: 'b/', Label: 'adult', ListType: 'White' } },
            { id: 'only-blocked/old', metadata: { TimeStamp: 6, ListType: 'Block' } },
            { id: 'b/sub/blocked', metadata: { TimeStamp: 5, Directory: 'b/sub/', ListType: 'Block' } },
            { id: 'only-normal/file', metadata: { TimeStamp: 4, Directory: 'only-normal/' } },
            { id: 'a/old', metadata: { TimeStamp: 3 } },
            { id: 'root', metadata: { TimeStamp: 2, ListType: 'Block' } },
        ];
        sqlite.exec('DELETE FROM file_summary_state');
        for (const { id, metadata } of files) {
            if (id.endsWith('/old')) {
                sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)').run(id, JSON.stringify(metadata));
            } else {
                await db.put(id, '', { metadata });
            }
        }
        for (const ready of [false, true]) {
            if (ready) sqlite.exec('INSERT INTO file_summary_state (ready) VALUES (1)');
            for (const accessStatus of ['normal', 'blocked', ['normal', 'blocked']]) {
                for (const options of [
                    { withDirectoryCounts: true },
                    { directory: 'a', countOnly: true },
                    { directory: 'b/', withDirectoryCounts: true },
                    { includeSubdirFiles: true, start: 1, count: 2 },
                    { label: 'adult', withDirectoryCounts: true },
                ]) {
                    const query = { ...options, accessStatus };
                    const actual = await db.queryFiles(query);
                    const expected = queryIndexFiles(files, query, { indexLastUpdated: actual.indexLastUpdated });
                    assert.deepEqual(actual, expected, JSON.stringify({ ready, query }));
                }
            }
        }
    });

    it('groups direct children and sorts tied directories by path across nested writes and deletes', async () => {
        for (const [id, TimeStamp] of [['a/f', 1], ['a-b/f', 1], ['a/nested/f', 2]]) {
            const Directory = id.slice(0, id.lastIndexOf('/') + 1);
            await db.put(id, '', { metadata: { Directory, TimeStamp } });
        }
        const page = await db.queryFiles({ withDirectoryCounts: true });
        assert.deepEqual(page.directories, ['a', 'a-b']);
        assert.deepEqual(page.directoryCounts, { a: 2, 'a-b': 1 });
        await db.delete('a/nested/f');
        assert.deepEqual((await db.queryFiles()).directories, ['a-b', 'a']);
    });

    it('keeps SQLite path order for tied full-width and emoji directories with and without filters', async () => {
        for (const Directory of ['🙂/', 'Ａ/', '🙂🙂/', '🙂Ａ/']) {
            await db.put(Directory + 'a.jpg', '', { metadata: { Directory, TimeStamp: 1 } });
        }
        const summary = await db.queryFiles();
        const filtered = await db.queryFiles({ search: 'a.jpg' });
        assert.deepEqual(summary.directories, ['Ａ', '🙂', '🙂Ａ', '🙂🙂']);
        assert.deepEqual(summary.directories, filtered.directories);
    });

    it('continues from a stable file boundary after insertions and merges legacy timestamps in order', async () => {
        for (const id of ['a', 'c', 'd']) {
            await db.put(id, '', { metadata: { TimeStamp: 5 } });
        }
        sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)').run('b', '{"TimeStamp":5}');
        const page = await db.queryFiles({ count: 2 });
        assert.deepEqual(page.files.map(file => file.id), ['a', 'b']);
        await db.put('new', '', { metadata: { TimeStamp: 6 } });
        const more = await db.queryFiles({ start: 1, count: 3, filesOnly: true, from: { id: 'b', uploaded: 5 } });
        assert.deepEqual(more.files.map(file => file.id), ['b', 'c', 'd']);
    });

    it('supports first and subsequent pages before summary tables and indexes are installed', async () => {
        await db.put('a', '', { metadata: { TimeStamp: 2 } });
        sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)').run('b', '{"TimeStamp":1}');
        sqlite.exec('DROP TABLE file_summary_state; DROP INDEX idx_files_legacy');
        const page = await db.queryFiles({ count: 1 });
        assert.equal(page.totalCount, 2);
        const more = await db.queryFiles({ start: 1, count: 1, filesOnly: true });
        assert.deepEqual(more.files.map(file => file.id), ['b']);
    });

    it('groups uploaders by IP and returns only the requested files and public fields', async () => {
        const ip = '2001:db8::1';
        sqlite.db.prepare('INSERT INTO files (id, metadata) VALUES (?, ?)').run('old', JSON.stringify({
            TimeStamp: 1, UploadIP: ip, UploadAddress: 'old location'
        }));
        await db.put('new', '', { metadata: {
            TimeStamp: 2, UploadIP: ip, UploadAddress: 'new location', FileType: 'image/jpeg', Tags: ['photo']
        } });
        await db.put('anonymous', '', { metadata: { TimeStamp: 3 } });
        assert.deepEqual(await db.listUploadIPs(0, 10), [{ ip, address: 'new location', count: 2 }]);
        const page = await db.listFilesByIP(ip, 1, 1);
        assert.equal(page.total, 2);
        assert.deepEqual(page.files.map(file => file.id), ['old']);
        const oldest = await db.listFilesByIP(ip, 0, 1, 'asc');
        assert.deepEqual(oldest, page);
        const result = await db.queryFiles({ projection: 'public', search: 'new' });
        assert.deepEqual(result.files[0].metadata, { TimeStamp: 2, FileType: 'image/jpeg' });
    });

    it('paginates equal timestamps without skipping or repeating files', async () => {
        const ids = Array.from({ length: 1005 }, (_, i) => 'album/' + String(i).padStart(4, '0'));
        const ip = '192.0.2.1';
        sqlite.db.prepare(`
            INSERT INTO files (id, metadata, directory, timestamp, upload_ip)
            SELECT value, json_object('Directory', 'album/', 'TimeStamp', 1, 'UploadIP', @ip), 'album/', 1, @ip
            FROM json_each(@ids)
        `).run({ ip, ids: JSON.stringify(ids) });
        const query = { directory: 'album/' };
        const page = await db.queryFiles({ ...query, start: 999, count: 5 });
        assert.deepEqual(page.files.map(file => file.id), ids.slice(999, 1004));
        const all = await db.queryFiles({ ...query, start: 999, count: -1 });
        assert.deepEqual(all.files.map(file => file.id), ids);
        const ascending = await db.listFilesByIP(ip, 1, ids.length, 'asc');
        assert.deepEqual(ascending.files.map(file => file.id), ids.slice(0, -1).reverse());
    });
});
