import { getDatabase } from '../databaseAdapter.js';
import { APIError } from '../apiResponse.js';
import { capabilities, DEFAULT_TAG_PROMPT, DEFAULT_DESCRIPTION_LENGTH, MAX_DESCRIPTION_LENGTH } from './capabilities.js';

export const AI_CONFIG_KEY = 'manage@sysConfig@ai';
const AI_LIMITS = { providers: 16, models: 256, maxOutputTokens: 8192, descriptionLength: { min: 10, max: MAX_DESCRIPTION_LENGTH } };
const DEFAULT_OUTPUT = { maxOutputTokens: AI_LIMITS.maxOutputTokens, structuredOutput: 'none' };
const encoder = new TextEncoder();
const fail = message => { throw new APIError('INVALID_CONFIG', message); };
const text = (value, max = 200) => typeof value === 'string' && value.length <= max ? value.trim() : fail('Invalid configuration text.');
const integer = (value, min, max, fallback) => {
    value = value ?? fallback;
    if (!Number.isInteger(value) || value < min || value > max) fail(`Expected a number between ${min} and ${max}.`);
    return value;
};

export function defaultAIConfig() {
    return {
        schemaVersion: 1, revision: 0, enabled: false,
        providers: [], models: [], defaultModelId: '', promptOverrides: {},
        capabilities: {
            'image.tags': { enabled: false, autoTagOnUpload: false, modelId: '', promptId: capabilities['image.tags'].promptId, language: 'zh-CN', maxTags: 6, preferredTags: [] },
            'image.description': { enabled: false, autoDescribeOnUpload: false, maxLength: DEFAULT_DESCRIPTION_LENGTH, modelId: '', promptId: capabilities['image.description'].promptId, language: 'zh-CN' },
            'image.ocr': { enabled: false, modelId: '', promptId: capabilities['image.ocr'].promptId }
        },
        execution: { ...DEFAULT_OUTPUT, requestDeadlineMs: 25000, providerTimeoutMs: 20000, maxBatchSize: 3, concurrency: 2 }
    };
}

export function capabilityModelId(config, capability) {
    return config.capabilities[capability]?.modelId || config.defaultModelId;
}

export function getVisionProvider(config, capability) {
    const modelId = capabilityModelId(config, capability);
    const model = config.models.find(item => item.id === modelId);
    if (!model?.vision) return;
    return config.providers.find(item => item.id === model.providerId && item.enabled);
}

export function validateProviderURL(value, env = {}) {
    let url;
    try { url = new URL(value); } catch { fail('Invalid provider Base URL.'); }
    if (url.username || url.password || url.search || url.hash) fail('Base URL cannot contain credentials, query parameters or fragments.');
    const host = url.hostname.toLowerCase();
    const local = host === 'localhost' || host.endsWith('.localhost') || !host.includes('.') ||
        host.startsWith('[') || /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);
    if (env.AI_ALLOW_PRIVATE_ENDPOINTS !== 'true' && (local || url.protocol !== 'https:')) fail('Use a public HTTPS provider URL.');
    if (!['http:', 'https:'].includes(url.protocol)) fail('Unsupported provider URL protocol.');
    return url.toString().replace(/\/$/, '');
}

export function normalizeAIConfig(input, env = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid AI settings.');
    const config = defaultAIConfig();
    config.enabled = input.enabled === true;
    config.revision = integer(input.revision, 0, Number.MAX_SAFE_INTEGER, 0);
    if (!Array.isArray(input.providers) || input.providers.length > AI_LIMITS.providers ||
        !Array.isArray(input.models) || input.models.length > AI_LIMITS.models) fail('Too many providers or models.');
    const ids = new Set();
    function id(value) {
        const result = text(value, 64);
        if (!/^[a-zA-Z0-9_-]+$/.test(result) || ids.has(result)) fail('Provider and model IDs must be unique.');
        ids.add(result);
        return result;
    }
    config.providers = input.providers.map(provider => {
        if (!['openai-compatible', 'openai-responses', 'anthropic'].includes(provider?.protocol)) fail('Unsupported provider protocol.');
        if (provider.credential?.source && provider.credential.source !== 'stored') fail('API Keys must be encrypted using AI_CONFIG_SECRET.');
        const credential = { source: 'stored' };
        return { id: id(provider.id), name: text(provider.name), protocol: provider.protocol,
            baseUrl: validateProviderURL(text(provider.baseUrl, 500), env), enabled: provider.enabled !== false, credential };
    });
    config.models = input.models.map(model => {
        if (!model || !config.providers.some(provider => provider.id === model.providerId)) fail('Model refers to a missing provider.');
        const modelName = text(model.model);
        if (!modelName) fail('Model name is required.');
        return { id: id(model.id), providerId: model.providerId, model: modelName, vision: model.vision === true };
    });
    config.defaultModelId = text(input.defaultModelId ?? '', 64);
    if (config.defaultModelId) {
        const model = config.models.find(item => item.id === config.defaultModelId);
        if (!model || !config.providers.some(item => item.id === model.providerId && item.enabled)) {
            fail('Choose a default model from an enabled provider.');
        }
    }
    for (const [key, options] of Object.entries(config.capabilities)) {
        const submitted = input.capabilities?.[key] ?? {};
        options.enabled = (submitted.enabled ?? options.enabled) === true;
        options.modelId = text(submitted.modelId ?? '', 64);
        if (options.modelId && !config.models.some(model => model.id === options.modelId)) fail('Feature refers to a missing model.');
        if (config.enabled && options.enabled && !getVisionProvider(config, key)) {
            fail('Choose an enabled vision model.');
        }
        if ('language' in options) {
            options.language = submitted.language ?? options.language;
            if (!['zh-CN', 'en'].includes(options.language)) fail('Unsupported output language.');
        }
        const override = input.promptOverrides?.[options.promptId];
        if (override) {
            const template = text(override.template, 8000);
            if (!template) fail('Prompt cannot be empty.');
            config.promptOverrides[options.promptId] = { template };
        }
    }
    const options = input.capabilities?.['image.tags'] ?? {};
    const preferredTags = options.preferredTags ?? [];
    if (!Array.isArray(preferredTags) || preferredTags.length > 100 || preferredTags.some(tag => typeof tag !== 'string' || Array.from(tag).length > 24)) fail('Invalid preferred tags.');
    const tags = config.capabilities['image.tags'];
    tags.autoTagOnUpload = options.autoTagOnUpload === true;
    tags.maxTags = integer(options.maxTags, 1, 10, 6);
    tags.preferredTags = preferredTags.map(tag => tag.trim()).filter(Boolean);
    const description = config.capabilities['image.description'];
    const submittedDescription = input.capabilities?.['image.description'];
    description.autoDescribeOnUpload = submittedDescription?.autoDescribeOnUpload === true;
    description.maxLength = integer(submittedDescription?.maxLength, AI_LIMITS.descriptionLength.min, AI_LIMITS.descriptionLength.max, description.maxLength);
    const execution = input.execution ?? {};
    const structuredOutput = execution.structuredOutput ?? DEFAULT_OUTPUT.structuredOutput;
    if (!['none', 'json'].includes(structuredOutput)) fail('Invalid structured output mode.');
    config.execution = {
        maxOutputTokens: integer(execution.maxOutputTokens, 64, AI_LIMITS.maxOutputTokens, DEFAULT_OUTPUT.maxOutputTokens),
        structuredOutput,
        requestDeadlineMs: integer(execution.requestDeadlineMs, 5000, 25000, 25000),
        providerTimeoutMs: integer(execution.providerTimeoutMs, 1000, 20000, 20000),
        maxBatchSize: integer(execution.maxBatchSize, 1, 3, 3), concurrency: integer(execution.concurrency, 1, 2, 2)
    };
    return config;
}

export async function getAIConfig(env) {
    const value = await getDatabase(env).get(AI_CONFIG_KEY);
    if (!value) return defaultAIConfig();
    try {
        const config = JSON.parse(value);
        config.defaultModelId ??= '';
        config.capabilities = { ...defaultAIConfig().capabilities, ...config.capabilities };
        config.execution = { ...DEFAULT_OUTPUT, ...config.execution };
        return config;
    }
    catch { throw new APIError('INVALID_CONFIG', 'Saved AI settings are invalid.', 503); }
}

export function maskAPIKey(apiKey) {
    return apiKey.length > 6 ? `${apiKey.slice(0, 2)}******${apiKey.slice(-4)}` : '******';
}

export function publicAIConfig(config, env) {
    return { ...config,
        limits: AI_LIMITS,
        providers: config.providers.map(provider => {
            const { apiKey, clearApiKey, ...publicProvider } = provider;
            const configured = provider.credential.source === 'stored' && !!provider.credential.encrypted;
            const maskedKey = configured ? provider.credential.maskedKey || '******' : '';
            return { ...publicProvider, credential: { source: 'stored', configured, maskedKey } };
        }),
        defaults: {
            tagPrompt: DEFAULT_TAG_PROMPT,
            prompts: Object.fromEntries(Object.values(capabilities).map(item => [item.promptId, item.defaultPrompt]))
        },
        canStoreCredentials: typeof env.AI_CONFIG_SECRET === 'string' && env.AI_CONFIG_SECRET.length >= 32
    };
}

function toBase64(bytes) { return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')); }
function fromBase64(value) { return Uint8Array.from(atob(value), char => char.charCodeAt(0)); }
async function masterKey(env) {
    if (typeof env.AI_CONFIG_SECRET !== 'string' || env.AI_CONFIG_SECRET.length < 32) throw new APIError('CREDENTIAL_CONFIG', 'Set AI_CONFIG_SECRET to at least 32 characters.', 503);
    const hash = await crypto.subtle.digest('SHA-256', encoder.encode(env.AI_CONFIG_SECRET));
    return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function prepareAIConfig(input, old, env, temporary = false) {
    const config = normalizeAIConfig(input, env);
    for (const provider of config.providers) {
        const submitted = input.providers.find(item => item.id === provider.id);
        const existing = old.providers.find(item => item.id === provider.id);
        const previous = existing?.credential;
        if (submitted.clearApiKey === true) continue;
        const apiKey = submitted.apiKey === undefined ? '' : text(submitted.apiKey, 2048);
        if (apiKey) {
            const key = await masterKey(env);
            if (temporary) { provider.credential.temporaryKey = apiKey; continue; }
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(provider.id) }, key, encoder.encode(apiKey));
            provider.credential.encrypted = { iv: toBase64(iv), value: toBase64(new Uint8Array(bytes)) };
            provider.credential.maskedKey = maskAPIKey(apiKey);
        } else if (previous?.source === 'stored' && previous.encrypted) {
            const origin = new URL(provider.baseUrl).origin;
            if (origin !== new URL(existing.baseUrl).origin && submitted.reuseKeyFor !== origin) {
                throw new APIError('PROVIDER_KEY_CONFIRM', 'Confirm the new API origin before reusing the saved key.');
            }
            provider.credential.encrypted = previous.encrypted;
            if (previous.maskedKey) provider.credential.maskedKey = previous.maskedKey;
        }
    }
    const selectedIds = new Set([config.defaultModelId]);
    for (const [key, options] of Object.entries(config.capabilities)) {
        if (config.enabled && options.enabled) selectedIds.add(capabilityModelId(config, key));
    }
    for (const model of config.models) {
        if (!selectedIds.has(model.id)) continue;
        const { credential } = config.providers.find(item => item.id === model.providerId);
        if (!credential.encrypted && !credential.temporaryKey) fail('The selected provider has no API Key.');
    }
    return config;
}

export async function resolveAPIKey(provider, env) {
    if (provider.credential.source !== 'stored') throw new APIError('CREDENTIAL_CONFIG', 'Enter the API Key in AI settings to encrypt it using AI_CONFIG_SECRET.', 503);
    if (provider.credential.temporaryKey) return provider.credential.temporaryKey;
    if (!provider.credential.encrypted) throw new APIError('PROVIDER_KEY_REQUIRED', 'Enter the API Key for this provider.');
    try {
        const encrypted = provider.credential.encrypted;
        const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(encrypted.iv), additionalData: encoder.encode(provider.id) }, await masterKey(env), fromBase64(encrypted.value));
        return new TextDecoder().decode(bytes);
    } catch { throw new APIError('CREDENTIAL_CONFIG', 'Cannot decrypt the API Key. Check AI_CONFIG_SECRET or enter the Key again.', 503); }
}
