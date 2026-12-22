import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client } from '../../../utils/storage/s3Client.js';
import { WebDAVAPI } from '../../../utils/storage/webdavAPI.js';
import { resolveS3Credentials, resolveWebDAVCredentials } from '../../../utils/metadata/channelCredentials.js';
import { cleanPersistedMetadata } from '../../../utils/metadata/metadataSecurity.js';
import { purgeFileBatch } from '../../../utils/purgeCache.js';
import { getDatabase } from '../../../utils/databaseAdapter.js';
import { batchMoveFilesInIndex } from '../../../utils/indexManager.js';
import { mapConcurrent, resolveBatch, runBatch } from '../../../utils/fileBatch.js';
import { isFileId } from '../../../utils/fileId.js';
import { buildExpiryMarkerKey, getExpiresAt, isMissingRecord } from '../../../utils/fileExpiryHelpers.js';
import { sanitizeUploadFolder } from '../../../upload/uploadTools.js';

export async function onRequest(context) {
    const url = new URL(context.request.url);
    try {
        const path = decodeURIComponent(context.params.path).split(',').join('/');
        const dist = url.searchParams.get('dist') || '';
        if (url.searchParams.get('folder') === 'true') {
            const result = await moveBatch(context, { folder: path, dist, cursor: url.searchParams.get('cursor') });
            return Response.json(result);
        }
        if (!isFileId(path)) throw new Error('Invalid file ID');
        const result = await moveBatch(context, { fileIds: [path], dist });
        const item = result.details[0];
        if (!item.success) {
            return Response.json({ success: false, error: item.error }, { status: item.error === 'CONFLICT' ? 409 : 400 });
        }
        return Response.json({ ...item, success: result.success, indexPending: result.indexPending }, {
            status: result.success ? 200 : 500,
        });
    } catch (error) {
        return Response.json({ success: false, error: error.message }, { status: 400 });
    }
}

export function moveBatch(context, payload) {
    return runBatch(context, 'move', payload, movePage);
}

async function movePage(context, payload, budget = { remaining: 45 }) {
    const { env, request } = context;
    const db = getDatabase(env);
    if (typeof payload?.dist !== 'string') throw new Error('dist is required');
    const dist = sanitizeUploadFolder(payload.dist);
    const { folder, fileIds, nextCursor, hasMore } = await resolveBatch(db, env, 'move', payload);
    let destination = dist ? dist + '/' : '';
    if (folder) {
        // WebDAV 的 MOVE 指定完整目标路径，管理端指定目标父目录。
        const target = payload.targetFolder ?? (destination + folder.split('/').pop());
        if (!isFileId(target)) throw new Error('Invalid folder');
        if (target === folder) throw new Error('SAME_PATH');
        if (target.startsWith(folder + '/')) throw new Error('DESTINATION_INSIDE_SOURCE');
        destination = target + '/';
    }

    // 扁平多选可能包含来自不同目录的同名文件，按选择顺序保留第一个目标。
    // 为每个文件预留目标检查、复制和删除，WebDAV 建目录使用剩余额度。
    if (env.SERVER_RUNTIME === 'node') budget.remaining = Infinity;
    budget.remaining -= 3 * fileIds.length;
    const batch = { db, env, budget, directories: new Map() };
    const targets = new Set();
    const operations = [];
    const details = await mapConcurrent(fileIds, env.SERVER_RUNTIME === 'node' ? 6 : 3, async fileId => {
        const relative = folder ? fileId.slice(folder.length + 1) : fileId.split('/').pop();
        const newFileId = destination + relative;
        const item = { fileId, newFileId, success: false };
        if (!isFileId(fileId) || !isFileId(newFileId)) return { ...item, error: 'INVALID_FILE' };
        if (fileId === newFileId) return { ...item, error: 'SAME_PATH' };
        if (targets.has(newFileId)) return { ...item, error: 'CONFLICT' };
        targets.add(newFileId);
        try {
            const result = await moveFile(batch, fileId, newFileId);
            if (result.error) return { ...item, error: result.error, retryable: result.retryable };
            operations.push({ originalFileId: fileId, newFileId, metadata: result.metadata });
            return { ...item, success: true, cleanupPending: result.cleanupPending };
        } catch (error) {
            console.error('Move file failed:', error);
            return { ...item, error: 'MOVE_FAILED', retryable: true };
        }
    });

    let indexPending = details.some(item => item.error === 'VERIFY_MOVE');
    if (operations.length) {
        const index = await batchMoveFilesInIndex(context, operations);
        indexPending ||= !index.success;
        const sources = operations.map(item => item.originalFileId);
        const directories = operations.flatMap(item => [item.originalFileId, item.newFileId])
            .map(id => id.split('/').slice(0, -1).join('/'));
        context.waitUntil(purgeFileBatch(env, new URL(request.url).origin, sources, directories));
    }

    const processed = details.filter(item => item.success).map(({ fileId, newFileId }) => ({ fileId, newFileId }));
    const failed = details.filter(item => !item.success).map(item => item.fileId);
    const cleanupPending = details.some(item => item.cleanupPending);
    return {
        success: !failed.length && !indexPending && !cleanupPending && !hasMore,
        processed, failed, details, indexPending, cleanupPending, nextCursor, hasMore,
    };
}

async function moveFile(batch, fileId, newFileId) {
    const { db } = batch;
    const source = await db.getWithMetadata(fileId);
    if (isMissingRecord(source)) return { error: 'MISSING' };
    const channel = source.metadata?.Channel;
    if (!channel || channel === 'Telegram') return { error: 'UNSUPPORTED' };
    if (!isMissingRecord(await db.getWithMetadata(newFileId))) return { error: 'CONFLICT' };

    const metadata = cleanPersistedMetadata(source.metadata);
    metadata.Directory = newFileId.slice(0, newFileId.lastIndexOf('/') + 1);
    const storage = await prepareStorageMove(batch, fileId, newFileId, source.metadata, metadata);
    if (storage.error) return storage;

    // 先保存目标记录。写入失败时撤销本次复制，保留原文件。
    try {
        if (db.moveFile) {
            const moved = await db.moveFile(fileId, newFileId, source.value, metadata);
            if (!moved) throw new Error('Source or destination changed');
        } else {
            await db.put(newFileId, source.value, { metadata });
        }
    } catch (error) {
        await storage.rollback?.();
        throw error;
    }

    if (!db.moveFile) {
        try {
            await db.delete(fileId);
        } catch (error) {
            // KV 可能已删除源记录但响应中断，保留已写入的目标，避免两边都丢失。
            console.error('Could not confirm source deletion:', error);
            return { error: 'VERIFY_MOVE' };
        }
    }
    let cleanupPending = false;
    try {
        await storage.removeSource?.();
    } catch (error) {
        console.warn('Failed to remove old storage object:', error);
        cleanupPending = true;
    }
    const expiresAt = getExpiresAt(metadata);
    if (expiresAt !== null && !db.listExpiredFiles) {
        try {
            await db.delete(buildExpiryMarkerKey(expiresAt, fileId));
        } catch (error) {
            console.warn('Failed to remove previous expiry marker:', error);
        }
    }
    return { metadata, cleanupPending };
}

async function prepareStorageMove(batch, fileId, newFileId, original, metadata) {
    const { db, env } = batch;
    if (original.Channel === 'CloudflareR2') {
        const bucket = env.img_r2;
        if (bucket.copyIfAbsent) {
            if (!await bucket.copyIfAbsent(fileId, newFileId)) return { error: 'CONFLICT' };
        } else {
            const object = await bucket.get(fileId);
            if (!object) return { error: 'MISSING' };
            const copied = await bucket.put(newFileId, object.body, {
                onlyIf: { etagDoesNotMatch: '*' },
                httpMetadata: object.httpMetadata,
                customMetadata: object.customMetadata,
            });
            if (copied === null) return { error: 'CONFLICT' };
        }
        return { rollback: () => bucket.delete(newFileId), removeSource: () => bucket.delete(fileId) };
    }

    if (original.Channel === 'S3') {
        const credentials = await resolveS3Credentials(db, env, original, batch);
        const { bucketName: Bucket, key } = credentials;
        if (!Bucket || !key) return { error: 'MISSING' };
        if (key === newFileId) return {};
        const client = createS3Client(credentials, { maxAttempts: 1 });
        try {
            await client.send(new HeadObjectCommand({ Bucket, Key: newFileId }));
            return { error: 'CONFLICT' };
        } catch (error) {
            if (error.$metadata?.httpStatusCode !== 404) throw error;
        }
        const encodedKey = key.split('/').map(encodeURIComponent).join('/');
        await client.send(new CopyObjectCommand({ Bucket, CopySource: '/' + Bucket + '/' + encodedKey, Key: newFileId }));
        metadata.S3FileKey = newFileId;
        return {
            rollback: () => client.send(new DeleteObjectCommand({ Bucket, Key: newFileId })),
            removeSource: () => client.send(new DeleteObjectCommand({ Bucket, Key: key })),
        };
    }

    if (original.Channel === 'WebDAV') {
        const oldPath = original.WebDAVFilePath;
        if (!oldPath) return { error: 'MISSING' };
        if (oldPath === newFileId) return {};
        const config = await resolveWebDAVCredentials(db, env, original, batch);
        if (!config.baseUrl) return { error: 'MISSING' };
        const api = new WebDAVAPI(config);
        try {
            await api.moveFile(oldPath, newFileId, false, batch);
        } catch (error) {
            if (error.code === 'BATCH_LIMIT') return { error: 'BATCH_LIMIT', retryable: true };
            if (error.status === 412) return { error: 'CONFLICT' };
            throw error;
        }
        metadata.WebDAVFilePath = newFileId;
        return { rollback: () => api.moveFile(newFileId, oldPath, false, batch) };
    }
    return {};
}
