import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';
import { defaultAIConfig } from '../functions/utils/ai/config.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';
import { sqliteDatabase } from './helpers/database.js';
import { fileMoves, fileSaves } from '../functions/utils/database/fileChanges.js';
import * as responses from '../functions/utils/apiResponse.js';

describe('update files', () => {
    let fixture, metadata, rename, move;
    const updates = loadFunction('functions/utils/metadata/fileUpdates.js');
    const original = {
        Channel: 'CloudflareR2', FileName: 'original.png', FileType: 'image/png',
        FileSizeBytes: 12, TimeStamp: 123, Directory: 'album/', Tags: ['keep'],
    };

    beforeEach(async () => {
        fixture = await managementFixture();
        const { fileIdentity, exceedsMetadataLimit } = await updates;
        metadata = await loadFunction('functions/api/manage/metadata/[[path]].js', { ...fixture.mocks, fileIdentity, exceedsMetadataLimit, getAIConfig: defaultAIConfig });
        rename = await loadFunction('functions/api/manage/rename/[[path]].js', fixture.mocks);
        move = await loadFunction('functions/api/manage/move/[[path]].js', fixture.mocks);
        await fixture.seed([{ id: 'album/photo.png', metadata: original }]);
    });

    function context(action, { id = 'album/photo.png', body, method = 'POST', query = '' } = {}) {
        return createContext(`https://test/api/manage/${action}/${id}${query}`, {
            method, body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
            env: fixture.env, params: { path: encodeURIComponent(id.replaceAll('/', ',')) },
        });
    }

    it('repairs a failed batch log without rewriting saved records or publishing failed items', async () => {
        const service = await loadFunction('functions/utils/metadata/fileUpdates.js', { ...fixture.mocks, ...responses });
        const { db } = fixture;
        const put = db.put;
        const writes = [];
        let available = false;
        db.put = async (key, ...args) => {
            if (key.startsWith('manage@index@operation_') && !available) throw new Error('log unavailable');
            writes.push(key);
            return put(key, ...args);
        };
        const save = repairIndex => service.updateFileMetadataBatch(context('metadata'), [
            { fileId: 'album/photo.png', repairIndex },
            { fileId: 'missing.png', repairIndex },
        ], metadata => {
            const changed = metadata.Description !== 'cat';
            metadata.Description = 'cat';
            return { changed };
        });
        const first = await save(false);
        assert.equal(first.results[0].saved, true);
        assert.equal(first.results[0].indexPending, true);
        assert.equal(first.results[1].saved, false);
        available = true;
        const retry = await save(true);
        assert.equal(retry.updated, 0);
        assert.equal(retry.results[0].indexPending, false);
        assert.equal(writes.length, 2);
        assert.equal(writes[0], 'album/photo.png');
        const log = JSON.parse(await db.get(writes[1]));
        assert.deepEqual(log.data.files, [{ fileId: 'album/photo.png', metadata: { ...original, Description: 'cat' } }]);
    });

    it('edits SQL metadata without rewriting the file or resurrecting replaced and deleted records', async () => {
        const { db, sqlite } = await sqliteDatabase();
        try {
            const id = 'album/photo.png';
            await db.put(id, 'original', { metadata: original });
            const record = await db.getWithMetadata(id);
            sqlite.exec(`CREATE TRIGGER forbid_file_rewrite BEFORE UPDATE OF value, timestamp, directory, channel, upload_ip
                ON files BEGIN SELECT RAISE(ABORT, 'Unexpected file rewrite'); END;`);
            const edits = fileSaves(db);
            const changed = { ...original, Tags: ['cat'], Description: 'cat' };
            assert.equal(await edits.update(id, record, changed), true);
            assert.equal(await edits.update(id, record, original), false);
            const edited = await db.getWithMetadata(id);
            assert.deepEqual(edited, { value: 'original', metadata: changed });
            await db.deleteFile(id);
            assert.equal(await edits.update(id, edited, original), false);
            assert.equal(await db.get(id), null);
        } finally {
            sqlite.db.close();
        }
    });

    it('checks the original SQL text when editing, moving and deleting legacy JSON', async () => {
        const { db, sqlite } = await sqliteDatabase();
        try {
            const text = String.raw`{ "TimeStamp": 1.0, "FileName": "\u0061.jpg", "Channel": "External" }`;
            for (const id of ['edit.jpg', 'move.jpg', 'delete.jpg']) {
                await sqlite.prepare('INSERT INTO files (id, value, metadata) VALUES (?, ?, ?)').bind(id, '', text).run();
            }
            const edit = await db.getWithMetadata('edit.jpg');
            const changed = { ...edit.metadata, FileName: 'b.jpg' };
            assert.deepEqual(JSON.parse(JSON.stringify(edit)), { value: '', metadata: edit.metadata });
            assert.equal(await db.updateFileMetadata('edit.jpg', edit, changed), true);
            assert.equal(await db.moveFile('move.jpg', 'b.jpg', await db.getWithMetadata('move.jpg'), changed), true);
            const removed = await db.getWithMetadata('delete.jpg');
            assert.equal(await db.removeFileRecord('delete.jpg', removed), true);
            assert.equal(await db.removeFileRecord('edit.jpg', edit), false);
            assert.equal((await db.getWithMetadata('edit.jpg')).metadata.FileName, 'b.jpg');
        } finally {
            sqlite.db.close();
        }
    });

    it('moves SQL records atomically and leaves both paths intact when a destination appears', async () => {
        const { db, sqlite } = await sqliteDatabase();
        try {
            await db.put('album/photo.png', 'original', { metadata: original });
            await db.put('taken.png', 'taken', { metadata: { ...original, Directory: '' } });
            const moves = fileMoves(db);
            const changed = { ...original, Directory: '', FileName: 'new.png' };
            const source = await db.getWithMetadata('album/photo.png');
            await assert.rejects(moves.move('album/photo.png', 'taken.png', source, changed));
            assert.equal(await db.get('album/photo.png'), 'original');
            assert.equal(await db.get('taken.png'), 'taken');
            assert.equal(await moves.move('album/photo.png', 'new.png', source, changed), true);
            assert.equal(await moves.flush(), true);
            assert.equal(await db.get('album/photo.png'), null);
            const row = await sqlite.prepare("SELECT directory, file_name FROM files WHERE id = 'new.png'").first();
            assert.equal(row.directory, null);
            assert.equal(row.file_name, changed.FileName);
            assert.equal((await db.getFileStats()).totalFiles, 2);
        } finally {
            sqlite.db.close();
        }
    });

    it('updates only allowed metadata fields and preserves file content and other metadata', async () => {
        const ctx = context('metadata', { method: 'PATCH', body: {
            FileName: '显示名称.jpg', FileType: 'image/jpeg', Channel: 'External', FileSizeBytes: 999, Tags: ['replace'],
        } });
        const response = await metadata.onRequest(ctx);
        assert.equal(response.status, 200);
        const expected = { ...original, FileName: '显示名称.jpg', FileType: 'image/jpeg' };
        assert.deepEqual((await response.json()).metadata, expected);
        assert.deepEqual(await fixture.db.getWithMetadata('album/photo.png'), { value: 'record-value', metadata: expected });
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        const index = await fixture.readFiles(ctx);
        assert.equal(index.success, true);
        assert.deepEqual(index.files, [{ id: 'album/photo.png', metadata: expected }]);
    });

    it('saves and clears descriptions and rejects stale results and oversize KV writes', async () => {
        const save = body => metadata.onRequest(context('metadata', { method: 'PATCH', body }));
        const { fileIdentity } = await updates;
        const sourceIdentity = await fileIdentity(original);
        const response = await save({ Description: ' A cat. ', sourceIdentity });
        assert.deepEqual((await response.json()).metadata, { ...original, Description: 'A cat.' });
        assert.equal((await save({ Description: 'test', sourceIdentity: 'stale' })).status, 409);
        assert.equal((await save({ Description: 'x'.repeat(51) })).status, 400);
        assert.deepEqual((await (await save({ Description: '' })).json()).metadata, original);
        const large = context('metadata', { method: 'PATCH', body: { FileName: 'x'.repeat(970), Description: 'test' } });
        assert.equal((await metadata.onRequest(large)).status, 413);
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
    });

    it('removes historical credentials from persisted metadata, response and index when editing', async () => {
        await fixture.seed([{ id: 'album/photo.png', metadata: {
            ...original, S3SecretAccessKey: 'test-secret', TgBotToken: 'test-token', WebDAVPassword: 'test-password', S3Endpoint: 'https://old.invalid',
        } }]);
        const ctx = context('metadata', { method: 'PATCH', body: { FileName: 'updated.png' } });
        const response = await metadata.onRequest(ctx);
        assert.equal(response.status, 200);
        const expected = { ...original, FileName: 'updated.png' };
        assert.deepEqual((await response.json()).metadata, expected);
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, expected);
        assert.deepEqual((await fixture.readFiles(ctx)).files[0].metadata, expected);
    });

    it('rejects invalid metadata edits and missing records without writing', async () => {
        for (const [options, status] of [
            [{ method: 'GET' }, 405],
            [{ method: 'PATCH', body: '{' }, 400],
            [{ method: 'PATCH', body: { FileSizeBytes: 999 } }, 400],
            [{ method: 'PATCH', id: 'missing.png', body: { FileName: 'new.png' } }, 404],
        ]) {
            const ctx = context('metadata', options);
            assert.equal((await metadata.onRequest(ctx)).status, status);
            assert.deepEqual(ctx.backgroundTasks, []);
        }
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
    });

    it('renames a file across directories while preserving metadata, content and index consistency', async () => {
        const ctx = context('rename', { body: { newFileId: 'new/renamed.png' } });
        const response = await rename.onRequest(ctx);
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.newFileId, 'new/renamed.png');
        const expected = { ...original, Directory: 'new/' };
        assert.deepEqual(result.metadata, expected);
        assert.equal(await fixture.db.getWithMetadata('album/photo.png'), null);
        assert.deepEqual(await fixture.db.getWithMetadata('new/renamed.png'), { value: 'record-value', metadata: expected });
        assert.equal(fixture.objects.has('album/photo.png'), false);
        assert.equal(fixture.objects.get('new/renamed.png'), 'file-content');
        assert.deepEqual((await fixture.readFiles(ctx)).files, [{ id: 'new/renamed.png', metadata: expected }]);
        assert.deepEqual(fixture.purges, [
            ['file', 'https://test/file/album/photo.png'], ['random', 'https://test', 'album', 'new'], ['public', 'https://test', 'album', 'new'],
        ]);
    });

    it('rejects rename collisions without overwriting either record or object', async () => {
        await fixture.seed([
            { id: 'album/photo.png', metadata: original },
            { id: 'existing.png', value: 'target-value', metadata: { ...original, FileName: 'target.png' } },
        ]);
        const ctx = context('rename', { body: { newFileId: 'existing.png' } });
        const response = await rename.onRequest(ctx);
        assert.equal(response.status, 409);
        assert.equal((await fixture.db.getWithMetadata('album/photo.png')).value, 'record-value');
        assert.equal((await fixture.db.getWithMetadata('existing.png')).value, 'target-value');
        assert.equal(fixture.objects.has('album/photo.png'), true);
        assert.deepEqual(ctx.backgroundTasks, []);
        assert.deepEqual(fixture.purges, []);
    });

    it('validates rename method, JSON, name and source existence before changing records', async () => {
        for (const [options, status] of [
            [{ method: 'GET' }, 405], [{ body: '{' }, 400],
            [{ body: { newFileId: ' ' } }, 400],
            [{ id: '', body: { newFileId: 'new.png' } }, 400],
            [{ id: 'missing.png', body: { newFileId: 'new.png' } }, 404],
        ]) {
            const ctx = context('rename', options);
            assert.equal((await rename.onRequest(ctx)).status, status);
            assert.deepEqual(ctx.backgroundTasks, []);
        }
        assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
        assert.equal(fixture.objects.has('album/photo.png'), true);
    });

    for (const [destination, newId, directory] of [['new/folder', 'new/folder/photo.png', 'new/folder/'], ['', 'photo.png', '']]) {
        it(`moves a file to ${destination || 'the root'} and preserves its name and metadata`, async () => {
            const ctx = context('move', { query: `?dist=${destination}` });
            const response = await move.onRequest(ctx);
            assert.equal(response.status, 200);
            assert.equal((await response.json()).newFileId, newId);
            assert.equal(await fixture.db.getWithMetadata('album/photo.png'), null);
            const expected = { ...original, Directory: directory };
            assert.deepEqual((await fixture.db.getWithMetadata(newId)).metadata, expected);
            assert.equal(fixture.objects.get(newId), 'file-content');
            assert.equal(fixture.objects.has('album/photo.png'), false);
            assert.deepEqual((await fixture.readFiles(ctx)).files, [{ id: newId, metadata: expected }]);
        });
    }

    it('rejects a move to the source, a descendant or an occupied path without touching storage', async () => {
        await fixture.db.put('taken/photo.png', 'keep');
        fixture.objects.set('taken/photo.png', 'other');
        for (const [id, query] of [
            ['album/photo.png', '?dist=album'],
            ['album/photo.png', '?dist=taken'],
            ['album', '?folder=true&dist=album/nested'],
            ['album', '?folder=true&dist='],
        ]) {
            const response = await move.onRequest(context('move', { id, query }));
            assert.equal(response.ok, false);
        }
        assert.equal(await fixture.db.get('taken/photo.png'), 'keep');
        assert.equal(fixture.objects.get('taken/photo.png'), 'other');
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.equal(await fixture.db.get('album/photo.png'), 'record-value');
    });

    it('moves unindexed descendants without overwriting conflicts or including similarly named folders', async () => {
        await fixture.db.put('album/sub/photo.png', 'new', { metadata: original });
        fixture.objects.set('album/sub/photo.png', 'nested');
        await fixture.db.put('albumish/keep.png', 'sibling', { metadata: original });
        await fixture.db.put('to/album/photo.png', 'existing', { metadata: original });
        const ctx = context('move', { id: 'album', query: '?folder=true&dist=to' });
        const body = await (await move.onRequest(ctx)).json();
        assert.equal(body.success, false);
        assert.deepEqual(body.failed, ['album/photo.png']);
        assert.deepEqual(body.processed, [{ fileId: 'album/sub/photo.png', newFileId: 'to/album/sub/photo.png' }]);
        assert.equal(await fixture.db.get('albumish/keep.png'), 'sibling');
        assert.equal(await fixture.db.get('to/album/photo.png'), 'existing');
        assert.equal(fixture.objects.get('to/album/sub/photo.png'), 'nested');
        assert.equal(fixture.objects.has('album/sub/photo.png'), false);
        const index = await fixture.readFiles(ctx);
        assert.deepEqual(index.files.map(file => file.id).sort(), ['album/photo.png', 'to/album/sub/photo.png']);
    });

    it('keeps the saved destination when KV loses the response after deleting the source', async () => {
        const remove = fixture.db.delete;
        fixture.db.delete = async id => {
            await remove(id);
            throw new Error('Connection lost');
        };
        const result = await move.moveBatch(context('move'), { fileIds: ['album/photo.png'], dist: 'to' });
        assert.equal(result.success, false);
        assert.equal(result.details[0].error, 'VERIFY_MOVE');
        assert.equal(await fixture.db.get('to/photo.png'), 'record-value');
        assert.equal(fixture.objects.get('to/photo.png'), 'file-content');
    });

    it('keeps the original object if the destination record cannot be saved', async () => {
        fixture.db.put = async () => { throw new Error('write failed'); };
        const response = await move.onRequest(context('move', { query: '?dist=to' }));
        assert.equal(response.ok, false);
        assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
        assert.equal(fixture.objects.has('to/photo.png'), false);
        assert.equal(await fixture.db.get('album/photo.png'), 'record-value');
    });

    it('undoes S3 copies and WebDAV moves when the renamed record cannot be saved', async () => {
        const source = 'album/photo.png';
        const target = 'to/photo.png';
        const operations = [];
        class HeadObjectCommand {}
        const moves = await loadFunction('functions/utils/fileMove.js', {
            ...fixture.mocks, HeadObjectCommand,
            DeleteObjectCommand: class { constructor({ Key }) { this.key = Key; } },
            resolveS3Credentials: async () => ({ bucketName: 'photos', key: source }),
            createS3Client: () => ({
                async send(command) {
                    if (command instanceof HeadObjectCommand) throw { $metadata: { httpStatusCode: 404 } };
                    operations.push(['delete', command.key]);
                },
            }),
            copyS3Object: async (_, bucket, from, to) => operations.push(['copy', from, to]),
            resolveWebDAVCredentials: async () => ({ baseUrl: 'https://dav.test' }),
            WebDAVAPI: class {
                async moveFile(from, to, overwrite) { operations.push(['move', from, to, overwrite]); }
            },
        });
        const route = await loadFunction('functions/api/manage/rename/[[path]].js', { ...fixture.mocks, ...moves });
        const put = fixture.db.put;
        fixture.db.put = (id, ...args) => {
            if (id === target) throw new Error('database unavailable');
            return put(id, ...args);
        };
        for (const record of [{ Channel: 'S3', S3FileKey: source }, { Channel: 'WebDAV', WebDAVFilePath: source }]) {
            await fixture.seed([{ id: source, metadata: { ...original, ...record } }]);
            const response = await route.onRequest(context('rename', { body: { newFileId: target } }));
            assert.equal(response.status, 500);
            assert.equal(await fixture.db.get(source), 'record-value');
            assert.equal(await fixture.db.get(target), null);
        }
        assert.deepEqual(operations, [
            ['copy', source, target], ['delete', target],
            ['move', source, target, false], ['move', target, source, false],
        ]);
    });

    for (const action of ['rename', 'move']) {
        it(`rolls back the R2 copy when the SQL source changes during ${action}`, async () => {
            const { db, sqlite } = await sqliteDatabase();
            try {
                const id = 'album/photo.png';
                const replacement = { ...original, TimeStamp: 456, Channel: 'External' };
                await db.put(id, '', { metadata: original });
                const put = fixture.env.img_r2.put;
                fixture.env.img_r2.put = async (...args) => {
                    await put(...args);
                    await db.put(id, '', { metadata: replacement });
                };
                const route = await loadFunction(`functions/api/manage/${action}/[[path]].js`, {
                    ...fixture.mocks, getDatabase: () => db,
                });
                const ctx = context(action, { body: { newFileId: 'new/photo.png' }, query: '?dist=new' });
                assert.equal((await route.onRequest(ctx)).status, 409);
                assert.deepEqual((await db.getWithMetadata(id)).metadata, replacement);
                assert.equal(await db.get('new/photo.png'), null);
                assert.equal(fixture.objects.has('new/photo.png'), false);
                assert.equal(fixture.objects.get(id), 'file-content');
                assert.deepEqual(fixture.purges, []);
            } finally {
                sqlite.db.close();
            }
        });

        it(`preserves the source when ${action} cannot copy the R2 object`, async () => {
            fixture.env.img_r2.put = async () => { throw new Error('storage unavailable'); };
            const ctx = context(action, { body: { newFileId: 'new.png' }, query: '?dist=new' });
            const response = await (action === 'rename' ? rename : move).onRequest(ctx);
            assert.equal(response.status, action === 'rename' ? 500 : 400);
            assert.equal((await response.json()).success, false);
            assert.deepEqual((await fixture.db.getWithMetadata('album/photo.png')).metadata, original);
            assert.equal(fixture.objects.get('album/photo.png'), 'file-content');
            assert.equal(fixture.objects.size, 1);
            assert.deepEqual(ctx.backgroundTasks, []);
            assert.deepEqual(fixture.purges, []);
        });

        it(`keeps legacy Telegram ${action} unsupported without changing the record`, async () => {
            await fixture.seed([{ id: 'legacy.png', metadata: { Channel: 'Telegram', FileName: 'legacy.png' } }]);
            const ctx = context(action, { id: 'legacy.png', body: { newFileId: 'new.png' }, query: '?dist=new' });
            const response = await (action === 'rename' ? rename : move).onRequest(ctx);
            assert.equal(response.status, 400);
            assert.equal((await response.json()).success, false);
            assert.notEqual(await fixture.db.getWithMetadata('legacy.png'), null);
            assert.deepEqual(ctx.backgroundTasks, []);
        });
    }
});
