import { createAIContext } from './index.js';
import { readUploadImage, waitForImageOperation, MAX_UPLOAD_IMAGE_BYTES } from './uploadImage.js';
import { getDatabase } from '../databaseAdapter.js';
import { capabilityModelId } from './config.js';
import { updateFileMetadataBatch, exceedsMetadataLimit, fileIdentity } from '../metadata/fileUpdates.js';
import { mergeTags } from '../tagHelpers.js';
import { normalizeMimeType } from '../mimeTypes.js';
import { isExpired } from '../fileExpiryHelpers.js';

const SOURCE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);

// 自动识别只写一次文件记录。KV 空间不足时优先保留标签，已有描述由用户管理。
async function saveUploadAnalysis(context, db, fileId, sourceIdentity, { tags, description }) {
    const result = await updateFileMetadataBatch(context, [{ fileId, sourceIdentity }], metadata => {
        if (isExpired(metadata)) return { changed: false };
        let changed = false;
        if (tags?.length) {
            const merged = mergeTags(metadata.Tags, tags, 'add');
            if (JSON.stringify(metadata.Tags) !== JSON.stringify(merged) && !exceedsMetadataLimit(db, { ...metadata, Tags: merged })) {
                metadata.Tags = merged;
                changed = true;
            }
        }
        if (description && !metadata.Description && !exceedsMetadataLimit(db, { ...metadata, Description: description })) {
            metadata.Description = description;
            changed = true;
        }
        return { changed };
    });
    return result.success && result.updated > 0;
}

function uploadTasks(config) {
    const tags = config.capabilities['image.tags'];
    const description = config.capabilities['image.description'];
    const tasks = [];
    if (tags?.enabled && tags.autoTagOnUpload) tasks.push('image.tags');
    if (description?.enabled && description.autoDescribeOnUpload) tasks.push('image.description');
    if (tasks.length === 2 && capabilityModelId(config, tasks[0]) === capabilityModelId(config, tasks[1])) {
        return [tasks];
    }
    return tasks;
}

export async function analyzeUploadedImage(context, fileId, metadata) {
    let timer;
    const controller = new AbortController();
    const { signal } = controller;
    try {
        if (!SOURCE_TYPES.has(normalizeMimeType(metadata?.FileType)) || metadata.Channel === 'External' ||
            Number(metadata.FileSizeBytes) > MAX_UPLOAD_IMAGE_BYTES) return false;
        const started = Date.now();
        timer = setTimeout(() => controller.abort(), 25000);
        const ai = createAIContext(context.env);
        const config = await waitForImageOperation(ai.getConfig(), signal);
        if (!config.enabled) return false;
        const tasks = uploadTasks(config);
        if (!tasks.length) return false;
        const deadlineAt = started + config.execution.requestDeadlineMs;
        clearTimeout(timer);
        if (deadlineAt <= Date.now()) return false;
        timer = setTimeout(() => controller.abort(), deadlineAt - Date.now());
        const sourceIdentity = await waitForImageOperation(fileIdentity(metadata), signal);
        const db = getDatabase(context.env);
        const record = await waitForImageOperation(db.getWithMetadata(fileId), signal);
        if (!record?.metadata || isExpired(record.metadata) || await waitForImageOperation(fileIdentity(record.metadata), signal) !== sourceIdentity) return false;
        const image = await readUploadImage(context, fileId, record, signal);
        signal.throwIfAborted();
        const data = {};
        async function recognize(capability) {
            try {
                const result = await waitForImageOperation(ai.invoke({ capability, input: { image }, deadlineAt, signal }), signal);
                Object.assign(data, result.data);
            } catch {
                console.warn('Automatic image recognition failed for', capability);
            }
        }
        if (config.execution.concurrency > 1) {
            await Promise.all(tasks.map(recognize));
        } else {
            for (const task of tasks) {
                if (signal.aborted) break;
                await recognize(task);
            }
        }
        if (!data.tags?.length && !data.description) return false;
        return await saveUploadAnalysis({ ...context, waitUntil: undefined }, db, fileId, sourceIdentity, data);
    } catch {
        // Storage errors may contain signed URLs or credentials; do not log upstream messages.
        console.warn('Could not read the uploaded image or save its analysis.');
        return false;
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}
