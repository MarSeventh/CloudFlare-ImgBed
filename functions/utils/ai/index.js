import { capabilityModelId, getAIConfig, resolveAPIKey } from './config.js';
import { capabilities, assemblePrompt } from './capabilities.js';
import { APIError } from '../apiResponse.js';
import { callProvider, listModels, ProviderError } from './providers/client.js';

export function createAIContext(env, { config, fetcher } = {}) {
    let configPromise;
    const load = () => configPromise ??= Promise.resolve(config ?? getAIConfig(env));
    const keyPromises = new Map();
    async function run(provider, timeout, signal, operation) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        if (signal?.aborted) abort();
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, timeout);
        try {
            if (!keyPromises.has(provider.id)) keyPromises.set(provider.id, resolveAPIKey(provider, env));
            return await operation({ provider, apiKey: await keyPromises.get(provider.id), signal: controller.signal, env, fetcher });
        } catch (error) {
            if (controller.signal.aborted) throw new ProviderError('TIMEOUT', 'AI request timed out or was cancelled.');
            if (error instanceof APIError) throw error;
            throw new ProviderError('PROVIDER_UNAVAILABLE', 'Cannot reach the AI provider.');
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    }

    return {
        getConfig: load,
        async listModels(providerId, signal) {
            const settings = await load();
            const provider = settings.providers.find(item => item.id === providerId);
            if (!provider) throw new APIError('INVALID_CONFIG', 'Choose a provider.');
            return run(provider, settings.execution.providerTimeoutMs, signal, listModels);
        },
        async invoke({ capability, input = {}, modelId, signal, deadlineAt = Date.now() + 25000 }) {
            const settings = await load();
            const test = capability === 'connection.test';
            const definition = capabilities[capability];
            const options = settings.capabilities[capability];
            if (!test && (!settings.enabled || !options?.enabled)) throw new APIError('AI_DISABLED', 'AI tagging is disabled.', 503);
            if (!test && !definition) throw new APIError('UNSUPPORTED_CAPABILITY', 'Unsupported AI capability.');
            const selectedId = test ? modelId : modelId ?? capabilityModelId(settings, capability);
            const model = settings.models.find(item => item.id === selectedId);
            const provider = settings.providers.find(item => item.id === model?.providerId);
            if (!model || !provider?.enabled) throw new APIError('INVALID_CONFIG', 'No enabled provider/model is selected.', 503);
            if (!test && definition.vision && (!model.vision || !input.image)) throw new APIError('UNSUPPORTED_INPUT', 'A vision model and an image are required.');
            const timeout = Math.min(settings.execution.providerTimeoutMs, deadlineAt - Date.now());
            if (timeout < 1000) throw new ProviderError('TIMEOUT', 'Request time budget exhausted. Retry this image.');
            const started = Date.now();
            const template = test ? '' : settings.promptOverrides[definition.promptId]?.template ?? definition.defaultPrompt;
            const prompt = test ? 'Reply with the word OK.' : assemblePrompt(definition, template, {
                language: options.language === 'en' ? 'English' : 'Simplified Chinese', maxTags: options.maxTags,
                preferredTags: JSON.stringify(options.preferredTags)
            });
            const response = await run(provider, timeout, signal, options =>
                callProvider({ ...options, model: model.model, execution: settings.execution, prompt, image: input.image }));
            const data = test ? { connected: true } : definition.parse(response.text, options);
            return { data, modelId: model.id, usage: response.usage, elapsedMs: Date.now() - started };
        }
    };
}
