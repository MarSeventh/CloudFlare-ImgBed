import { getDatabase } from '../databaseAdapter.js';
import { batchAddFilesToIndex } from '../indexManager.js';
import { cleanPersistedMetadata } from './metadataSecurity.js';
import { purgePublicFileListCache, purgeRandomFileListCache } from '../purgeCache.js';
import { APIError, errorResult } from '../apiResponse.js';
import { isFileId } from '../fileId.js';

const encoder = new TextEncoder();
export function validateFileId(fileId) {
    if (!isFileId(fileId) || encoder.encode(fileId).length > 512) {
        throw new APIError('INVALID_FILE', 'Invalid file ID.');
    }
}

// 只比较文件本身，识别期间对标签和描述的修改由更新操作合并。
export async function fileIdentity(metadata) {
    const fields = ['TimeStamp', 'FileName', 'FileType', 'FileSizeBytes', 'FileSize', 'Channel', 'ChannelName', 'TgFileId', 'S3FileKey', 'HfFilePath', 'WebDAVFilePath', 'ExternalLink'];
    const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(fields.map(key => metadata[key] ?? null))));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function exceedsMetadataLimit(db, metadata) {
    return db.metadataLimit != null && encoder.encode(JSON.stringify(metadata)).length > db.metadataLimit;
}

export async function updateFileMetadataBatch(context, items, update) {
    const db = getDatabase(context.env);
    const files = [];
    const results = [];
    const dirs = new Set();
    for (const item of items) {
        try {
            const record = await db.getWithMetadata(item.fileId);
            if (!record?.metadata) throw new APIError('FILE_NOT_FOUND', 'File no longer exists.', 404);
            if (item.sourceIdentity && await fileIdentity(record.metadata) !== item.sourceIdentity) throw new APIError('FILE_CHANGED', 'File changed. Generate suggestions again.', 409);
            const metadata = cleanPersistedMetadata({ ...record.metadata });
            const { changed, result } = update(metadata, item);
            if (exceedsMetadataLimit(db, metadata)) throw new APIError('METADATA_TOO_LARGE', 'File metadata exceeds the KV 1 KB limit. Reduce the metadata size.', 413);
            if (changed) {
                await db.put(item.fileId, record.value, { metadata });
                const dir = metadata.Directory || item.fileId.slice(0, Math.max(0, item.fileId.lastIndexOf('/')));
                dirs.add(dir);
                dirs.add('');
                const segments = dir.split('/').filter(Boolean);
                while (segments.length > 1) { segments.pop(); dirs.add(segments.join('/')); }
            }
            // A retry after an index-log failure must also repair unchanged metadata.
            if (changed || item.repairIndex === true) files.push({ fileId: item.fileId, metadata });
            results.push({ fileId: item.fileId, ...result, saved: true, changed, indexPending: false });
        } catch (error) { results.push({ fileId: item.fileId, saved: false, error: errorResult(error) }); }
    }
    if (files.length) {
        const indexed = await batchAddFilesToIndex(context, files, { skipExisting: false });
        if (!indexed.success) {
            const affected = new Set(files.map(file => file.fileId));
            for (const result of results) if (affected.has(result.fileId)) result.indexPending = true;
        }
    }
    if (dirs.size) {
        const origin = new URL(context.request.url).origin;
        const invalidation = Promise.all([purgePublicFileListCache(origin, ...dirs), purgeRandomFileListCache(origin, ...dirs)]);
        if (context.waitUntil) context.waitUntil(invalidation); else await invalidation;
    }
    return {
        success: results.every(result => result.saved && !result.indexPending), total: items.length,
        updated: results.filter(result => result.saved && result.changed).length, results,
        errors: results.filter(result => !result.saved || result.indexPending).map(result => ({ fileId: result.fileId, error: result.error?.message || 'Changes saved; index synchronization needs retry.' }))
    };
}
