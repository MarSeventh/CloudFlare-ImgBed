import { APIError, readBoundedBody } from '../../apiResponse.js';
import { protocols } from './protocols.js';
import { validateProviderURL } from '../config.js';

// 网关可能把 502 或 504 的 JSON 替换为错误页。用 424 表示供应商调用失败，保留具体原因。
export class ProviderError extends APIError {
    constructor(code, message, details) {
        super(code, message, 424, details);
    }
}

async function providerErrorDetails(response, apiKey) {
    const safeIdentifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) && !value.includes(apiKey) ? value : '';
    let value;
    if (response.headers.get('Content-Type')?.includes('application/json')) {
        try { value = JSON.parse(new TextDecoder().decode(await readBoundedBody(response, 8 * 1024))); }
        catch { /* Only bounded, structured identifiers are included in errors. */ }
    } else { await response.body?.cancel(); }
    const code = safeIdentifier(value?.error?.code);
    const type = safeIdentifier(value?.error?.type);
    const requestId = safeIdentifier(response.headers.get('x-request-id')) || safeIdentifier(value?.request_id);
    return { status: response.status, ...(code ? { code } : {}), ...(type ? { type } : {}), ...(requestId ? { requestId } : {}) };
}

async function requestJSON({ provider, apiKey, env, signal, fetcher = fetch }, path, body) {
    const baseUrl = validateProviderURL(provider.baseUrl, env);
    const headers = protocols[provider.protocol].headers(apiKey);
    const options = { headers, redirect: 'manual', signal };
    if (body) {
        headers['Content-Type'] = 'application/json';
        options.method = 'POST';
        options.body = JSON.stringify(body);
    }
    const response = await fetcher(baseUrl + path, options);
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ProviderError('PROVIDER_REDIRECT', 'Provider endpoint redirected. Use its final API Base URL.');
    }
    if (!response.ok) {
        if (response.status === 401) {
            const details = await providerErrorDetails(response, apiKey);
            throw new ProviderError('PROVIDER_AUTH', 'Provider or its upstream service rejected authentication (HTTP 401).', details);
        }
        if (response.status === 403) {
            const challenged = response.headers.get('cf-mitigated') === 'challenge';
            let securityPage = false;
            if (response.headers.get('Content-Type')?.includes('text/html')) {
                try {
                    const page = new TextDecoder().decode(await readBoundedBody(response, 8 * 1024));
                    securityPage = /cf-chl-|Cloudflare Ray ID|Just a moment|Attention Required/i.test(page);
                } catch { /* Error pages remain bounded and are never returned to the client. */ }
            } else { await response.body?.cancel(); }
            if (challenged || securityPage) throw new ProviderError('PROVIDER_BLOCKED', 'Provider security protection blocked this request (HTTP 403). Check its firewall or WAF rules for the API endpoint.', { status: 403 });
            throw new ProviderError('PROVIDER_FORBIDDEN', 'Provider denied this request (HTTP 403). Check model/image permissions and provider access rules.', { status: 403 });
        }
        const details = await providerErrorDetails(response, apiKey);
        if (response.status === 429) throw new ProviderError('PROVIDER_RATE_LIMIT', 'Provider rate limit reached. Retry later.', details);
        throw new ProviderError('PROVIDER_ERROR', `Provider returned HTTP ${response.status}. Check the model and endpoint.`, details);
    }
    const limit = body ? 64 * 1024 : 2 * 1024 * 1024;
    try { return JSON.parse(new TextDecoder().decode(await readBoundedBody(response, limit))); }
    catch (error) {
        if (signal?.aborted) throw error;
        if (response.headers.get('Content-Type')?.includes('text/html')) {
            throw new ProviderError('PROVIDER_HTML', 'The provider returned a web page. Check the API Base URL.');
        }
        if (error.code === 'INPUT_TOO_LARGE') {
            throw new ProviderError('PROVIDER_RESPONSE_TOO_LARGE', 'Provider response is too large.');
        }
        throw new ProviderError('PROVIDER_INVALID_JSON', 'The provider did not return valid JSON.');
    }
}

export async function callProvider(options) {
    const { provider } = options;
    const protocol = protocols[provider.protocol];
    const value = await requestJSON(options, protocol.path, protocol.request(options));
    const text = protocol.text(value);
    if (typeof text !== 'string' || !text.trim()) throw new ProviderError('INVALID_RESPONSE', 'Provider returned empty or truncated output.');
    const input = value.usage?.input_tokens ?? value.usage?.prompt_tokens;
    const output = value.usage?.output_tokens ?? value.usage?.completion_tokens;
    return { text, usage: value.usage ? {
        inputTokens: Number.isFinite(input) ? input : null,
        outputTokens: Number.isFinite(output) ? output : null
    } : null };
}

export async function listModels(options) {
    const anthropic = options.provider.protocol === 'anthropic';
    const models = new Set();
    let path = anthropic ? '/models?limit=1000' : '/models';
    for (let page = 0; page < 5; page++) {
        const result = await requestJSON(options, path);
        if (!Array.isArray(result?.data)) throw new ProviderError('INVALID_MODEL_LIST', 'Expected a list of models.');
        for (const entry of result.data) {
            const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
            if (id && id.length <= 200) models.add(id);
        }
        if (!anthropic || !result.has_more) return [...models];
        if (!result.last_id) break;
        path = '/models?limit=1000&after_id=' + encodeURIComponent(result.last_id);
    }
    throw new ProviderError('INVALID_MODEL_LIST', 'Could not load the complete model list.');
}
