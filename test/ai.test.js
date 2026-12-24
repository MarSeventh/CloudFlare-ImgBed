import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import * as responses from '../functions/utils/apiResponse.js';
import { createContext } from './helpers/context.js';
import { png } from './helpers/files.js';
import { defaultAIConfig, getVisionProvider, normalizeAIConfig, prepareAIConfig } from '../functions/utils/ai/config.js';
import { createAIContext } from '../functions/utils/ai/index.js';

describe('Image analysis', () => {
    let db, mocks;

    beforeEach(() => {
        db = memoryDatabase();
        mocks = { ...responses, getDatabase: () => db };
    });

    function context(url, body) { return createContext(url, { method: 'POST', body }); }

    it('routes image tagging to the default model unless a vision model is explicitly selected', async () => {
        const input = defaultAIConfig();
        input.enabled = true;
        input.capabilities['image.tags'].enabled = true;
        input.defaultModelId = 'first';
        input.providers = ['a', 'b'].map(id => ({
            id, name: id, protocol: 'openai-compatible', baseUrl: `https://${id}.example.org/v1`, apiKey: 'test-' + id
        }));
        input.models = [
            { id: 'first', providerId: 'a', model: 'vision', vision: true },
            { id: 'second', providerId: 'b', model: 'vision', vision: true },
            { id: 'text', providerId: 'a', model: 'text-only', vision: false }
        ];
        const calls = [];
        const fetcher = async (url, options) => {
            calls.push([new URL(url).host, JSON.parse(options.body).model]);
            return Response.json({ choices: [{ message: { content: '{"tags":["cat"]}' } }] });
        };
        async function tag() {
            const config = await prepareAIConfig(input, defaultAIConfig(), { AI_CONFIG_SECRET: 'x'.repeat(32) }, true);
            return createAIContext({}, { config, fetcher }).invoke({ capability: 'image.tags', input: { image: 'data:image/png;base64,AA==' } });
        }
        await tag();
        input.defaultModelId = 'second';
        await tag();
        input.defaultModelId = 'text';
        await assert.rejects(tag(), /vision model/);
        input.capabilities['image.tags'].modelId = 'second';
        await tag();
        delete input.defaultModelId;
        await tag();
        input.capabilities['image.tags'].modelId = 'missing';
        input.defaultModelId = 'first';
        await assert.rejects(tag(), /missing model/);
        assert.deepEqual(calls, [
            ['a.example.org', 'vision'], ['b.example.org', 'vision'],
            ['b.example.org', 'vision'], ['b.example.org', 'vision']
        ]);
    });

    it('uses the requested output fields across protocols and keeps valid partial results', async () => {
        for (const protocol of ['openai-compatible', 'openai-responses', 'anthropic']) {
            const input = defaultAIConfig();
            input.enabled = true;
            input.defaultModelId = 'vision';
            input.providers = [{ id: 'provider', name: 'Test', protocol, baseUrl: 'https://example.org/v1', apiKey: 'test' }];
            input.models = [{ id: 'vision', providerId: 'provider', model: 'test', vision: true }];
            input.execution.structuredOutput = 'json';
            input.capabilities['image.tags'].enabled = true;
            input.capabilities['image.description'].enabled = true;
            input.capabilities['image.description'].language = 'en';
            input.capabilities['image.description'].maxLength = 12;
            input.capabilities['image.ocr'].enabled = true;
            const promptId = input.capabilities['image.description'].promptId;
            input.promptOverrides[promptId] = { template: 'Describe in {language}.' };
            const config = await prepareAIConfig(input, defaultAIConfig(), { AI_CONFIG_SECRET: 'x'.repeat(32) }, true);
            let reply, body;
            const fetcher = async (_, options) => {
                body = JSON.parse(options.body);
                const text = JSON.stringify(reply);
                if (protocol === 'anthropic') return Response.json({ content: [{ type: 'text', text }] });
                if (protocol === 'openai-responses') return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
                return Response.json({ choices: [{ message: { content: text } }] });
            };
            const ai = createAIContext({}, { config, fetcher });
            const invoke = capability => ai.invoke({ capability, input: { image: 'data:image/png;base64,AA==' } });
            reply = { tags: ['cat'], description: 'A cat.' };
            const both = ['image.tags', 'image.description'];
            assert.deepEqual((await invoke(both)).data, reply);
            assert.match(JSON.stringify(body), /Describe in English/);
            if (protocol === 'anthropic') assert.deepEqual(body.output_config.format.schema.required, ['tags', 'description']);
            assert.match(JSON.stringify(body), /at most 12 characters/);
            reply = { description: '🐈'.repeat(15) };
            assert.equal((await invoke('image.description')).data.description, '🐈'.repeat(12));
            reply = { tags: ['cat'], description: null };
            assert.deepEqual((await invoke(both)).data, { tags: ['cat'] });
            await assert.rejects(invoke('image.description'), { code: 'INVALID_RESPONSE' });
            reply = { text: '# Hello\n\nTest' };
            assert.deepEqual((await invoke('image.ocr')).data, reply);
            if (protocol === 'anthropic') assert.deepEqual(body.output_config.format.schema.required, ['text']);
            else assert.match(JSON.stringify(body), /"detail":"high"/);
            reply = { text: '' };
            assert.equal((await invoke('image.ocr')).data.text, '');
            config.capabilities['image.ocr'].enabled = false;
            await assert.rejects(invoke('image.ocr'), { code: 'AI_DISABLED' });
        }
    });

    it('reports why tagging is unavailable and respects the selected vision model', async () => {
        const config = defaultAIConfig();
        const route = await loadFunction('functions/utils/ai/preview.js', {
            ...mocks, getVisionProvider,
            createAIContext: () => createAIContext({}, { config })
        });
        async function checkStatus(disabledReason) {
            const request = createContext('https://test/api/manage/ai/tags');
            const response = await route.handleImageRequest(request, 'image.tags');
            const status = await response.json();
            assert.equal(status.enabled, !disabledReason);
            assert.equal(status.disabledReason, disabledReason);
        }

        await checkStatus('AI_DISABLED');
        config.enabled = true;
        await checkStatus('TAGGING_DISABLED');
        config.capabilities['image.tags'].enabled = true;
        await checkStatus('MODEL_UNAVAILABLE');

        const provider = { id: 'provider', enabled: true, credential: { encrypted: {} } };
        config.providers = [provider];
        config.models = [
            { id: 'vision', providerId: provider.id, vision: true },
            { id: 'text', providerId: provider.id, vision: false }
        ];
        config.defaultModelId = 'vision';
        await checkStatus();
        config.defaultModelId = 'text';
        await checkStatus('MODEL_UNAVAILABLE');
        config.capabilities['image.tags'].modelId = 'vision';
        await checkStatus();
        provider.enabled = false;
        await checkStatus('MODEL_UNAVAILABLE');
        provider.enabled = true;
        delete provider.credential.encrypted;
        await checkStatus('MODEL_UNAVAILABLE');
    });

    it('normalizes AI preview MIME while retaining format, signature, and size checks', async () => {
        const calls = [];
        const route = await loadFunction('functions/utils/ai/preview.js', {
            isExpired: () => false,
            ...mocks,
            createAIContext: () => ({
                getConfig: async () => ({ enabled: true, capabilities: { 'image.tags': { enabled: true } }, execution: { maxBatchSize: 5, concurrency: 1, requestDeadlineMs: 10000 } }),
                invoke: async options => { calls.push(options); return { data: { tags: ['test'] } }; },
            }),
            validateFileId: () => {},
            fileIdentity: async () => 'identity',
        });
        for (const [original, preview, bytes, error] of [
            ['IMAGE/PNG; charset=binary', 'image/png; charset=binary', png(), null],
            ['image/svg+xml', 'image/png', png(), 'UNSUPPORTED_INPUT'],
            ['image/png', 'image/png', new Uint8Array(24), 'INVALID_IMAGE'],
            ['image/png', 'image/svg+xml', png(), 'INVALID_IMAGE'],
            ['image/png', 'image/png', new Uint8Array(256 * 1024 + 1), 'INVALID_IMAGE'],
        ]) {
            await db.put('photo.png', '', { metadata: { FileType: original } });
            const form = new FormData();
            form.set('items', JSON.stringify([{ fileId: 'photo.png' }]));
            form.set('image0', new File([bytes], 'preview.png', { type: preview }));
            const response = await route.handleImageRequest(context('https://test/api/manage/ai/tags', form), 'image.tags');
            const { results } = await response.json();
            assert.equal(results[0].error?.code ?? null, error);
        }
        assert.equal(calls.length, 1);
        assert.equal(calls[0].input.image.startsWith('data:image/png;base64,'), true);
    });

    it('keeps tagging and automatic upload tagging opt-in while preserving saved values', () => {
        const input = defaultAIConfig();
        const tags = input.capabilities['image.tags'];
        assert.equal(tags.enabled, false);
        assert.equal(tags.autoTagOnUpload, false);

        tags.enabled = true;
        tags.autoTagOnUpload = true;
        const saved = normalizeAIConfig(input).capabilities['image.tags'];
        assert.equal(saved.enabled, true);
        assert.equal(saved.autoTagOnUpload, true);

        delete tags.autoTagOnUpload;
        assert.equal(normalizeAIConfig(input).capabilities['image.tags'].autoTagOnUpload, false);
    });

    it('rejects stale automatic tag writes without changing metadata', async () => {
        await db.put('photo.png', '', { metadata: { FileName: 'photo.png', FileType: 'image/png', TimeStamp: 1, Tags: ['existing'] } });
        const updates = await loadFunction('functions/utils/metadata/fileUpdates.js', {
            getDatabase: () => db,
            batchAddFilesToIndex: async () => ({ success: true }),
            cleanPersistedMetadata: value => value,
            purgePublicFileListCache: async () => {},
            purgeRandomFileListCache: async () => {},
            APIError: responses.APIError,
            errorResult: responses.errorResult,
        });
        const service = await loadFunction('functions/utils/tagService.js', {
            ...updates, APIError: responses.APIError, validateTag: tag => !!tag,
        });
        const identity = await updates.fileIdentity((await db.getWithMetadata('photo.png')).metadata);
        const changed = (await db.getWithMetadata('photo.png')).metadata;
        changed.TimeStamp = 2;
        await db.put('photo.png', '', { metadata: changed });
        const result = await service.applyTagItems({ env: {}, request: new Request('https://test/upload') }, [{ fileId: 'photo.png', tags: ['new'], sourceIdentity: identity }]);
        assert.equal(result.results[0].saved, false);
        assert.equal(result.results[0].error.code, 'FILE_CHANGED');
        assert.deepEqual((await db.getWithMetadata('photo.png')).metadata.Tags, ['existing']);
    });

});
