import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';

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
