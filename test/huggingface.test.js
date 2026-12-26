import assert from 'node:assert/strict';
import { HuggingFaceAPI } from '../functions/utils/storage/huggingfaceAPI.js';
import { resolveHuggingFaceCredentials, resolveS3Credentials } from '../functions/utils/metadata/channelCredentials.js';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import { onRequest as repository } from '../functions/api/manage/sysConfig/huggingface.js';
import { onRequest as upload } from '../functions/api/manage/sysConfig/upload.js';

describe('Hugging Face repository management', () => {
    const target = { name: 'photos', repo: 'owner/photos' };
    const key = 'manage@sysConfig@upload';
    const originalFetch = globalThis.fetch;
    let db;
    const post = (handler, body) => handler(createContext('https://test/api/manage/sysConfig', {
        method: 'POST', env: { img_url: db }, body: JSON.stringify(body),
    }));
    const settings = async () => JSON.parse(await db.get(key));

    beforeEach(async () => {
        db = memoryDatabase();
        const channel = { ...target, token: 'stored', isPrivate: false };
        await db.put(key, JSON.stringify({ huggingface: { channels: [channel, { ...channel, name: 'backup' }] } }));
    });
    afterEach(() => { globalThis.fetch = originalFetch; });

    it('only changes visibility on an explicit edit and saves it across channels after HF accepts it', async () => {
        const requests = [];
        globalThis.fetch = async (url, init) => {
            requests.push([url, init.method, JSON.parse(init.body)]);
            return requests.length === 1 ? new Response(null, { status: 403 }) : Response.json({ private: true });
        };
        await post(upload, await settings());
        assert.equal(requests.length, 0);
        const change = { ...await settings(), hfChange: { ...target, isPrivate: true } };
        assert.equal((await (await post(upload, change)).json()).error.code, 'HF_ACCESS');
        assert.ok((await settings()).huggingface.channels.every(item => !item.isPrivate));
        assert.equal((await post(upload, change)).status, 200);
        assert.deepEqual(requests[1], ['https://huggingface.co/api/datasets/owner/photos/settings', 'PUT', { private: true }]);
        assert.ok((await settings()).huggingface.channels.every(item => item.isPrivate));
        assert.equal((await settings()).hfChange, undefined);
    });

    it('creates buckets with explicit visibility and checks a concurrent creation before uploading', async () => {
        for (const isPrivate of [true, false]) {
            const api = HuggingFaceAPI.fromChannel({ ...target, storageType: 'bucket', token: 'hub', isPrivate });
            const calls = [];
            globalThis.fetch = async (url, init) => {
                calls.push([url, init.method, init.body]);
                return init.method === 'GET' ? new Response(null, { status: 404 }) : Response.json({ id: target.repo });
            };
            await api.createRepoIfNotExists();
            assert.deepEqual(calls[1], ['https://huggingface.co/api/buckets/owner/photos', 'POST',
                JSON.stringify({ visibility: isPrivate ? 'private' : 'public' })]);
        }
        const responses = [new Response(null, { status: 404 }), new Response(null, { status: 409 }), Response.json({ private: false })];
        globalThis.fetch = async () => responses.shift();
        const api = HuggingFaceAPI.fromChannel({ ...target, storageType: 'bucket', token: 'hub', isPrivate: true });
        await assert.rejects(api.createRepoIfNotExists(), /public/);
    });

    it('keeps same-name buckets and datasets separate for settings, history and S3 credentials', async () => {
        const config = await settings();
        const bucket = { ...target, name: 'bucket', storageType: 'bucket' };
        config.huggingface.channels.push({ ...bucket, token: 'hub', accessKeyId: 'key', secretAccessKey: 'secret' });
        config.s3 = { channels: [{ name: 'bucket', bucketName: 'other' }] };
        await db.put(key, JSON.stringify(config));
        const calls = [];
        globalThis.fetch = async (url, init) => {
            calls.push([url, init.method, init.headers.Authorization]);
            return Response.json({ private: true, size: 1234 });
        };
        assert.equal((await post(upload, { ...config, hfChange: { ...bucket, isPrivate: true } })).status, 200);
        assert.deepEqual(calls[0], ['https://huggingface.co/api/buckets/owner/photos/settings', 'PUT', 'Bearer hub']);
        const details = await post(repository, { ...bucket, action: 'refresh' });
        assert.deepEqual((await details.json()).info, { isPrivate: true, usedStorage: 1234 });
        assert.deepEqual((await settings()).huggingface.channels.map(item => item.isPrivate), [false, false, true]);
        assert.equal((await post(repository, { ...bucket, action: 'squash', confirmation: bucket.repo })).status, 400);
        assert.equal(calls.length, 2);
        const creds = await resolveS3Credentials(db, {}, { Channel: 'HuggingFace', ChannelName: 'bucket', S3FileKey: 'a.jpg' });
        assert.equal(creds.endpoint, 'https://owner.s3.hf.co');
        assert.equal(creds.bucketName, 'photos');
        assert.equal(creds.accessKeyId, 'key');
        assert.equal(creds.token, undefined);

        // Only one Dataset still matches the old file, even though the Bucket has the same repo ID.
        const channels = config.huggingface.channels.filter(channel => channel.name !== 'backup');
        await db.put(key, JSON.stringify({ huggingface: { channels } }));
        const legacy = await resolveHuggingFaceCredentials(db, {}, {
            Channel: 'HuggingFace', HfRepo: target.repo, HfFilePath: 'a.jpg',
        });
        assert.equal(legacy.token, 'stored');
    });

    it('only squashes main after the saved channel, repository and confirmation agree', async () => {
        const calls = [];
        globalThis.fetch = async (url, init) => {
            calls.push([url, init.headers.Authorization]);
            return Response.json({ commitId: 'squashed' });
        };
        const request = { ...target, action: 'squash', confirmation: target.repo, token: 'ignored' };
        assert.equal((await post(repository, { ...request, confirmation: 'wrong' })).status, 400);
        assert.equal((await post(repository, { ...request, repo: 'owner/other', confirmation: 'owner/other' })).status, 409);
        assert.equal((await post(repository, request)).status, 200);
        assert.deepEqual(calls, [['https://huggingface.co/api/datasets/owner/photos/super-squash/main', 'Bearer stored']]);
    });
});

async function deleteWithResponses(replies) {
    const delays = [];
    const requests = [];
    const { HuggingFaceAPI } = await loadFunction('functions/utils/storage/huggingfaceAPI.js', {}, {
        fetch: async (url, init) => {
            requests.push({ url, body: init.body });
            const response = replies.shift();
            if (response instanceof Error) throw response;
            assert.ok(response, 'unexpected extra request');
            return response;
        },
        setTimeout: (callback, delay) => { delays.push(delay); callback(); },
    });
    const deleted = await new HuggingFaceAPI('test-token', 'owner/repo').deleteFile('folder/image.png');
    return { deleted, delays, requests };
}

describe('HuggingFace deletion retries', () => {
    it('retries network errors, conflicts and throttling and accepts a deleted file', async () => {
        const result = await deleteWithResponses([
            new TypeError('fetch failed'),
            new Response(null, { status: 409 }),
            new Response(null, { status: 429, headers: { RateLimit: '"api";r=0;t=12' } }),
            new Response(null, { status: 404, headers: { 'X-Error-Code': 'EntryNotFound' } }),
        ]);
        assert.equal(result.deleted, true);
        assert.deepEqual(result.delays, [1000, 2000, 12000]);
        assert.equal(new Set(result.requests.map(request => request.body)).size, 1);
    });

    it('stops on permanent errors and bounds attempts and delay on temporary errors', async () => {
        assert.deepEqual((await deleteWithResponses([new Response(null, { status: 403 })])).delays, []);
        const result = await deleteWithResponses(Array.from({ length: 4 }, () => new Response(null, { status: 503, headers: { 'Retry-After': '3' } })));
        assert.equal(result.deleted, false);
        assert.equal(result.requests.length, 4);
        assert.deepEqual(result.delays, [3000, 3000, 3000]);
        const limited = await deleteWithResponses([new Response(null, { status: 429, headers: { 'Retry-After': '60' } })]);
        assert.equal(limited.deleted, false);
        assert.deepEqual(limited.delays, []);
    });
});
