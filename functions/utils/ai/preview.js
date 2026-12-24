import { createAIContext } from './index.js';
import { getVisionProvider } from './config.js';
import { getDatabase } from '../databaseAdapter.js';
import { APIError, json, readBoundedBody, errorResult, errorResponse } from '../apiResponse.js';
import { validateFileId, fileIdentity } from '../metadata/fileUpdates.js';
import { normalizeMimeType, resolveFileType } from '../mimeTypes.js';
import { isExpired } from '../fileExpiryHelpers.js';

const ORIGINAL_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);
export async function handleImageRequest(context, capability) {
    try {
        const ai = createAIContext(context.env);
        const config = await ai.getConfig();
        const enabled = key => !!(config.enabled && config.capabilities[key]?.enabled);
        const maxImageBytes = capability === 'image.ocr' ? 1024 * 1024 : 256 * 1024;
        const maxBatchSize = capability === 'image.tags' ? config.execution.maxBatchSize : 1;
        if (context.request.method === 'GET') {
            if (capability === 'image.tags') {
                let disabledReason;
                if (!config.enabled) disabledReason = 'AI_DISABLED';
                else if (!config.capabilities[capability]?.enabled) disabledReason = 'TAGGING_DISABLED';
                else if (!getVisionProvider(config, capability)?.credential?.encrypted) disabledReason = 'MODEL_UNAVAILABLE';
                return json({ enabled: !disabledReason, disabledReason, maxBatchSize, maxImageBytes });
            }
            return json({
                description: enabled('image.description'),
                ocr: enabled('image.ocr'),
                maxDescriptionLength: config.capabilities['image.description'].maxLength
            });
        }
        if (context.request.method !== 'POST') return json({ error: { message: 'Use GET or POST.' } }, 405);
        if (!capability) throw new APIError('INVALID_INPUT', 'Choose an image feature.');
        if (!enabled(capability)) throw new APIError('AI_DISABLED', 'Enable this feature in AI settings first.', 503);
        const deadlineAt = Date.now() + config.execution.requestDeadlineMs;
        const bytes = await readBoundedBody(context.request, maxBatchSize * maxImageBytes + 16 * 1024);
        let form, items;
        try {
            form = await new Response(bytes, { headers: { 'Content-Type': context.request.headers.get('Content-Type') || '' } }).formData();
            const serialized = form.get('items');
            if (typeof serialized !== 'string' || serialized.length > 8192) throw new Error();
            items = JSON.parse(serialized);
        } catch { throw new APIError('INVALID_INPUT', 'Invalid image form.'); }
        if (!Array.isArray(items) || !items.length || items.length > maxBatchSize) throw new APIError('INVALID_INPUT', `Provide 1–${maxBatchSize} images per request.`);
        const ids = new Set();
        for (const item of items) {
            validateFileId(item?.fileId);
            if (ids.has(item.fileId)) throw new APIError('INVALID_INPUT', 'Duplicate file IDs.');
            ids.add(item.fileId);
        }
        const results = new Array(items.length);
        let cursor = 0;
        const db = getDatabase(context.env);
        async function worker() {
            while (cursor < items.length) {
                const index = cursor++;
                const item = items[index];
                try {
                    if (deadlineAt - Date.now() < 1500) throw new APIError('TIMEOUT', 'Time budget exhausted. Retry this image.', 504);
                    const image = form.get(`image${index}`);
                    const previewType = normalizeMimeType(image?.type);
                    if (!image || typeof image.arrayBuffer !== 'function' || !image.size || image.size > maxImageBytes || !['image/jpeg', 'image/webp', 'image/png'].includes(previewType)) throw new APIError('INVALID_IMAGE', 'Invalid preview format or size.');
                    const record = await db.getWithMetadata(item.fileId);
                    if (!record?.metadata || isExpired(record.metadata)) throw new APIError('FILE_NOT_FOUND', 'File no longer exists.', 404);
                    const type = normalizeMimeType(resolveFileType(item.fileId, record.metadata.FileType));
                    if (!ORIGINAL_TYPES.has(type)) throw new APIError('UNSUPPORTED_INPUT', 'Only static image previews are supported.');
                    const signature = new Uint8Array(await image.slice(0, 12).arrayBuffer());
                    const matches = previewType === 'image/jpeg' ? signature[0] === 255 && signature[1] === 216 : previewType === 'image/png' ? signature[0] === 137 && signature[1] === 80 && signature[2] === 78 && signature[3] === 71 : String.fromCharCode(...signature.slice(0, 4)) === 'RIFF' && String.fromCharCode(...signature.slice(8, 12)) === 'WEBP';
                    if (!matches) throw new APIError('INVALID_IMAGE', 'Preview format does not match its content.');
                    const sourceIdentity = await fileIdentity(record.metadata);
                    const buffer = new Uint8Array(await image.arrayBuffer());
                    let binary = '';
                    for (let offset = 0; offset < buffer.length; offset += 8192) binary += String.fromCharCode(...buffer.subarray(offset, offset + 8192));
                    const result = await ai.invoke({ capability, input: { image: `data:${previewType};base64,${btoa(binary)}` }, deadlineAt, signal: context.request.signal });
                    results[index] = { fileId: item.fileId, sourceIdentity, ...result.data, usage: result.usage, elapsedMs: result.elapsedMs };
                } catch (error) { results[index] = { fileId: item.fileId, error: errorResult(error) }; }
            }
        }
        await Promise.all(Array.from({ length: Math.min(items.length, config.execution.concurrency) }, worker));
        return json({ results }, results.every(item => !item.error) ? 200 : 207);
    } catch (error) { return errorResponse(error); }
}
