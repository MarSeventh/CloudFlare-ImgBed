import assert from 'node:assert/strict';
import { sqliteDatabase } from './helpers/database.js';
import { readNativeFiles, listNativeFilesByIP, listNativeUploadIPs } from '../functions/utils/nativeFileQuery.js';
import { queryIndexFiles } from '../functions/utils/queryIndexFiles.js';

describe('native file queries', () => {
    let sqlite, db, context;
    beforeEach(async () => {
        ({ sqlite, db } = await sqliteDatabase());
        context = { env: { img_d1: sqlite } };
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
            { search: 'été' }, { search: 'été', directory: dir, countOnly: true, channel: 'S3' },
            { search: '%', includeTags: ['a', '旅行'], excludeTags: ['b'] },
            { excludeTags: ['ÉTÉ'], includeSubdirFiles: true }, { includeTags: ['旅行', '旅行'] },
            { channel: ['s3', 'discord'], channelName: 'S3:default', fileType: 'image', accessStatus: 'normal' },
            { channelName: 'default', accessStatus: 'blocked', label: 'adult' },
            { listType: 'None', label: ['normal', 'teen'], fileType: ['other', 'video'] },
            { fileType: ['audio', 'video'], includeSubdirFiles: true }
        ]) {
            const actual = await readNativeFiles(context, options);
            const expected = queryIndexFiles(files, options, { indexLastUpdated: actual.indexLastUpdated });
            assert.deepEqual(actual, expected, JSON.stringify(options));
        }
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
        assert.deepEqual(await listNativeUploadIPs(sqlite, 0, 10), [{ ip, address: 'new location', count: 2 }]);
        const page = await listNativeFilesByIP(sqlite, ip, 1, 1);
        assert.equal(page.total, 2);
        assert.deepEqual(page.files.map(file => file.id), ['old']);
        const result = await readNativeFiles(context, { projection: 'public', search: 'new' });
        assert.deepEqual(result.files[0].metadata, { TimeStamp: 2, FileType: 'image/jpeg' });
    });

    it('paginates equal timestamps without skipping or repeating files', async () => {
        const ids = Array.from({ length: 1005 }, (_, i) => 'album/' + String(i).padStart(4, '0'));
        for (const id of ids) await db.put(id, '', { metadata: { Directory: 'album/', TimeStamp: 1 } });
        const query = { directory: 'album/' };
        const page = await readNativeFiles(context, { ...query, start: 999, count: 5 });
        assert.deepEqual(page.files.map(file => file.id), ids.slice(999, 1004));
        const all = await readNativeFiles(context, { ...query, start: 999, count: -1 });
        assert.deepEqual(all.files.map(file => file.id), ids);
    });
});
