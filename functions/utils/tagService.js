import { updateFileMetadataBatch, validateFileId } from './metadata/fileUpdates.js';
import { mergeTags, validateTag } from './tagHelpers.js';
import { APIError } from './apiResponse.js';

export function validateTagItems(items, { maxItems = 1000, maxTags = 1000, maxTagLength = 512 } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > maxItems) throw new APIError('INVALID_INPUT', `Provide between 1 and ${maxItems} files.`);
    const ids = new Set();
    for (const item of items) {
        validateFileId(item?.fileId);
        if (ids.has(item.fileId)) throw new APIError('INVALID_INPUT', 'Duplicate file IDs.');
        ids.add(item.fileId);
        if (!Array.isArray(item.tags) || item.tags.length > maxTags || item.tags.some(tag => !validateTag(tag) || Array.from(tag).length > maxTagLength)) {
            throw new APIError('INVALID_TAGS', `Tags must be valid strings, at most ${maxTagLength} characters each and ${maxTags} per file.`);
        }
    }
}

export async function applyTagItems(context, items, action = 'add', limits = {}) {
    validateTagItems(items, limits);
    if (!['add', 'set', 'remove'].includes(action)) throw new APIError('INVALID_ACTION', 'Use add, set or remove.');
    return updateFileMetadataBatch(context, items, (metadata, item) => {
        const tags = mergeTags(metadata.Tags || [], item.tags, action);
        const changed = JSON.stringify(metadata.Tags || []) !== JSON.stringify(tags);
        if (changed) metadata.Tags = tags;
        return { changed, result: { tags } };
    });
}
