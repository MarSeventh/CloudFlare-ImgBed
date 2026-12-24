import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';
import { defaultAIConfig } from '../functions/utils/ai/config.js';
import { createContext } from './helpers/context.js';
import { managementFixture } from './helpers/management.js';

describe('update files', () => {
    let fixture, metadata, rename, move;
    const updates = loadFunction('functions/utils/metadata/fileUpdates.js');
    const original = {
        Channel: 'CloudflareR2', FileName: 'original.png', FileType: 'image/png',
        FileSizeBytes: 12, TimeStamp: 123, Directory: 'album/', Tags: ['keep'],
    };

    beforeEach(async () => {
        fixture = await managementFixture();
        const { fileIdentity, exceedsKVLimit } = await updates;
        metadata = await loadFunction('functions/api/manage/metadata/[[path]].js', { ...fixture.mocks, fileIdentity, exceedsKVLimit, getAIConfig: defaultAIConfig });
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
        large.env.img_url = {};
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

    for (const action of ['rename', 'move']) {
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
