import { runtimeCapabilities } from '../../deploy/common/runtime.js';
import { usesS3Storage } from './storage/storageRouting.js';
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { copyS3Object, createS3Client } from './storage/s3Client.js';
import { WebDAVAPI } from './storage/webdavAPI.js';
import { resolveS3Credentials, resolveWebDAVCredentials } from './metadata/channelCredentials.js';
import { cleanPersistedMetadata } from './metadata/metadataSecurity.js';
import { fileMoves } from './database/fileChanges.js';
import { isMissingRecord } from './fileExpiryHelpers.js';

export function createMoveBatch(db, env, budget, count = 1) {
    budget ??= { remaining: runtimeCapabilities(env).fileRequestBudget };
    // 每个文件预留目标检查、复制和删除，WebDAV 建目录使用剩余额度。
    budget.remaining -= 3 * count;
    return { db, env, budget, directories: new Map(), moves: fileMoves(db) };
}

export async function moveFile(batch, fileId, newFileId) {
    const { db } = batch;
    const source = await db.getWithMetadata(fileId);
    if (isMissingRecord(source) || !source.metadata) return { error: 'MISSING' };
    const channel = source.metadata?.Channel;
    if (!channel || channel === 'Telegram') return { error: 'UNSUPPORTED' };
    if (!isMissingRecord(await db.getWithMetadata(newFileId))) return { error: 'CONFLICT' };

    const metadata = cleanPersistedMetadata(source.metadata);
    metadata.Directory = newFileId.slice(0, newFileId.lastIndexOf('/') + 1);
    const storage = await prepareStorageMove(batch, fileId, newFileId, source.metadata, metadata);
    if (storage.error) return storage;

    // 存储端与数据库不能共用事务。记录保存失败时撤销本次复制或 WebDAV 移动，
    // 确认记录已更新后才清理源对象。KV 源记录删除结果不明确时保留目标。
    try {
        const confirmed = await batch.moves.move(fileId, newFileId, source, metadata);
        if (!confirmed) return { error: 'VERIFY_MOVE' };
    } catch (error) {
        await storage.rollback?.();
        if (error.code === 'FILE_CHANGED') return { error: 'CONFLICT' };
        throw error;
    }

    let cleanupPending = false;
    try {
        await storage.removeSource?.();
    } catch (error) {
        console.warn('Failed to remove old storage object:', error);
        cleanupPending = true;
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

    if (usesS3Storage(original)) {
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
        await copyS3Object(client, Bucket, key, newFileId);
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
