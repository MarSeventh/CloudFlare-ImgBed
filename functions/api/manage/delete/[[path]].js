import { createS3Client } from '../../../utils/storage/s3Client.js';
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { mapConcurrent, resolveBatch, runBatch } from "../../../utils/fileBatch.js";
import { purgeFileBatch, purgeCFCache, purgeRandomFileListCache, purgePublicFileListCache } from "../../../utils/purgeCache";
import { removeFileFromIndex, batchRemoveFilesFromIndex } from "../../../utils/indexManager.js";
import { getDatabase } from '../../../utils/databaseAdapter.js';
import { isFileId } from '../../../utils/fileId.js';
import { getSubrequestBudget, buildExpiryMarkerKey, getExpiresAt, isMissingRecord } from '../../../utils/fileExpiryHelpers.js';
import { DiscordAPI } from '../../../utils/storage/discordAPI.js';
import { HuggingFaceAPI } from '../../../utils/storage/huggingfaceAPI.js';
import { WebDAVAPI } from '../../../utils/storage/webdavAPI.js';
import {
    resolveDiscordCredentials,
    resolveHuggingFaceCredentials,
    resolveS3Credentials,
    resolveWebDAVCredentials,
} from '../../../utils/metadata/channelCredentials.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env, params } = context;

    const url = new URL(request.url);

    if (url.searchParams.get('folder') === 'true') {
        try {
            const folder = decodeURIComponent(params.path).split(',').join('/');
            const result = await deleteBatch(context, { folder, cursor: url.searchParams.get('cursor') });
            // 旧版文件夹接口的 failed 为文件 ID 数组。
            result.failed = result.failed.map(item => item.fileId);
            return Response.json(result, { headers: corsHeaders });
        } catch (error) {
            return Response.json({ success: false, error: error.message }, { status: 400, headers: corsHeaders });
        }
    }

    // 单个文件删除处理
    try {
        // 解码params.path
        params.path = decodeURIComponent(params.path);
        const fileId = params.path.split(',').join('/');
        const cdnUrl = `https://${url.hostname}/file/${fileId}`;

        const result = await deleteFile(env, fileId, cdnUrl, url, { requestBudget: createDeleteRequestBudget(env, 1) });
        if (!result || !result.deleted) {
            throw new Error('Delete file failed');
        } else {
            // 记录不存在时也可能有残留索引，因此仍需清理。
            const index = await removeFileFromIndex(context, fileId);
            if (!index.success) throw new Error('File deleted but index update failed');
        }

        return new Response(JSON.stringify({
            success: true,
            fileId: fileId,
            // 请求成功不代表记录曾存在，existed 用于区分这两种情况。
            existed: result.existed
        }), {
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    } catch (e) {
        return new Response(JSON.stringify({
            success: false,
            error: e.message
        }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
    }
}

export function deleteBatch(context, payload) {
    return runBatch(context, 'delete', payload, deletePage);
}

async function deletePage(context, payload, budget) {
    const { env, request } = context;
    const url = new URL(request.url);
    const db = getDatabase(env);
    const { fileIds, nextCursor, hasMore = false } = await resolveBatch(db, env, 'delete', payload);
    const batch = { db };
    const requestBudget = createDeleteRequestBudget(env, fileIds.length);
    const details = await mapConcurrent(fileIds, env.SERVER_RUNTIME === 'node' ? 6 : 3, async fileId => {
        const result = await deleteFile(env, fileId, null, url, { requestBudget, batch });
        return {
            fileId,
            success: result.deleted,
            existed: result.existed,
            error: result.deleted ? '' : 'Delete file failed',
            code: result.code,
            retryable: !result.deleted && result.existed && !['FILE_CHANGED', 'TOO_MANY_PARTS'].includes(result.code),
        };
    });
    if (budget && requestBudget) budget.remaining = Math.min(budget.remaining, requestBudget.remaining);
    const deleted = details.filter(item => item.success).map(item => item.fileId);
    const missing = details.filter(item => item.success && !item.existed).map(item => item.fileId);
    const failed = details.filter(item => !item.success).map(({ fileId, error }) => ({ fileId, error }));
    let indexPending = false;
    if (deleted.length) {
        const index = await batchRemoveFilesFromIndex(context, deleted);
        indexPending = !index.success;
        const removed = details.filter(item => item.success && item.existed).map(item => item.fileId);
        const directories = removed.map(id => id.split('/').slice(0, -1).join('/'));
        context.waitUntil(purgeFileBatch(env, url.origin, removed, directories));
    }
    return {
        success: !failed.length && !indexPending && !hasMore,
        deleted, missing, failed, details, indexPending, nextCursor, hasMore,
    };
}

// 按渠道删除存储中的文件对象，不处理数据库记录；返回 false 表示渠道删除失败
// 有效期清理先删除存储、再按条件删除记录，并据返回值决定是否保留记录重试，因此单独导出
// options.requestBudget ({ remaining }) is the allowance beyond each file's one storage request; it limits extra requests
// for Discord chunk messages and rate-limit retries. Passed in by manual deletion and expiry cleanup from the subrequest budget
export async function deleteStoredFile(env, fileId, img, options = {}) {
    // 如果是R2渠道的图片，需要删除R2中对应的图片
    if (img.metadata?.Channel === 'CloudflareR2') {
        const R2DataBase = env.img_r2;
        await R2DataBase.delete(fileId);
    }

    // S3 渠道的图片，需要删除S3中对应的图片
    if (img.metadata?.Channel === 'S3') {
        return await deleteS3File(env, img, options.batch);
    }

    // Discord 渠道的图片，需要删除 Discord 中对应的消息
    if (img.metadata?.Channel === 'Discord') {
        return await deleteDiscordFile(env, img, options);
    }

    // HuggingFace 渠道的图片，需要删除 HuggingFace 中对应的文件
    if (img.metadata?.Channel === 'HuggingFace') {
        return await deleteHuggingFaceFile(env, img, options.batch);
    }

    // WebDAV 渠道的图片，需要删除 WebDAV 中对应的文件
    if (img.metadata?.Channel === 'WebDAV') {
        return await deleteWebDAVFile(env, img, options.batch);
    }

    // R2 删除失败会抛出；Telegram、外链等渠道只删除记录
    return true;
}

// The Discord request allowance shared within one manual delete request; Pages / Workers limit subrequests per invocation,
// Node (Docker) has no limit. First take one storage request per file in the request (always sent, as without a limit);
// remaining is what's left after that
export function createDeleteRequestBudget(env, fileCount) {
    return env.SERVER_RUNTIME === 'node' ? undefined : { remaining: getSubrequestBudget(env) - fileCount };
}

// Core function to delete one file; for options.requestBudget see deleteStoredFile
export async function deleteFile(env, fileId, cdnUrl, url, options = {}) {
    if (!isFileId(fileId)) {
        return { deleted: false, existed: false, code: 'INVALID_FILE' };
    }

    try {
        // 读取图片信息
        const db = options.batch?.db ?? getDatabase(env);
        const img = await db.getWithMetadata(fileId);

        // 如果文件记录不存在，直接返回成功（幂等删除），标记 existed=false 供调用方区分
        if (isMissingRecord(img)) {
            console.warn(`File ${fileId} not found in database, skipping delete`);
            return { deleted: true, existed: false };
        }

        if (!await deleteStoredFile(env, fileId, img, options)) {
            return { deleted: false, existed: true, code: options.failureCode || 'STORAGE' };
        }

        // Deleting a Discord chunked file message by message takes a while: read the record again before deleting it;
        // if a new upload with the same name replaced it, keep the new file
        if (img.metadata?.Channel === 'Discord' && img.metadata?.IsChunked === true) {
            const current = await db.getWithMetadata(fileId);
            if (!isMissingRecord(current) && current.value !== img.value) {
                console.warn(`File ${fileId} was replaced while its Discord messages were being deleted, keeping it`);
                return { deleted: false, existed: true, code: 'FILE_CHANGED' };
            }
        }

        // 删除数据库中的记录
        // 注意：容量统计现在由索引自动维护，删除文件后索引更新时会自动重新计算
        await db.delete(fileId);

        const expiresAt = getExpiresAt(img.metadata);
        if (expiresAt !== null && typeof db.listExpiredFiles !== 'function') {
            try {
                await db.delete(buildExpiryMarkerKey(expiresAt, fileId));
            } catch (error) {
                // 文件已删除；残留标记由后续清理任务重试移除。
                console.warn('Failed to remove deleted file expiry marker:', error);
            }
        }

        if (!options.batch) {
            await purgeCFCache(env, cdnUrl);
            const directory = fileId.split('/').slice(0, -1).join('/');
            await purgeRandomFileListCache(url.origin, directory);
            await purgePublicFileListCache(url.origin, directory);
        }

        return { deleted: true, existed: true };
    } catch (e) {
        console.error('Delete file failed:', e);
        return { deleted: false, existed: true };
    }
}

// 删除 S3 渠道的图片
async function deleteS3File(env, img, batch) {
    const db = batch?.db ?? getDatabase(env);
    const s3Credentials = await resolveS3Credentials(db, env, img.metadata, batch);
    const s3Client = createS3Client(s3Credentials, batch && env.SERVER_RUNTIME !== 'node' ? { maxAttempts: 1 } : {});

    const bucketName = s3Credentials.bucketName;
    const key = s3Credentials.key;

    try {
        await s3Client.send(new DeleteObjectCommand({
            Bucket: bucketName,
            Key: key,
        }));
        return true;
    } catch (error) {
        console.error("S3 Delete Failed:", error);
        return false;
    }
}

// 删除 Discord 渠道的图片（删除 Discord 消息）
async function deleteDiscordFile(env, img, options) {
    const { batch, requestBudget } = options;
    const db = batch?.db ?? getDatabase(env);
    const discordCredentials = await resolveDiscordCredentials(db, env, img.metadata, batch);
    const botToken = discordCredentials.botToken;
    const channelId = discordCredentials.channelId;
    // Chunked files have no DiscordMessageId; each chunk's message ID is in the chunk list in the record value
    const messageIds = img.metadata?.IsChunked === true
        ? parseDiscordChunkMessageIds(img)
        : [discordCredentials.messageId].filter(Boolean);

    if (!botToken || !channelId || messageIds.length === 0) {
        console.warn('Discord file missing required metadata for deletion');
        return false;
    }

    // The allowance only tracks what's beyond each file's own one request. A chunked file's first message uses that request;
    // each of the others is reserved from the allowance first. If the allowance is too small, send no request, so only part
    // of the chunks is never deleted; other files deleted at the same time can't use the reserved requests
    let reserved = 0;
    if (requestBudget && messageIds.length > 1) {
        if (requestBudget.remaining < messageIds.length - 1) {
            options.failureCode = messageIds.length > getSubrequestBudget(env) ? 'TOO_MANY_PARTS' : 'BATCH_LIMIT';
            console.warn('Discord file needs more delete requests than this request has left');
            return false;
        }
        reserved = messageIds.length - 1;
        requestBudget.remaining -= reserved;
    }

    try {
        const discordAPI = new DiscordAPI(botToken);
        // Delete one by one; any failure keeps the record. Messages already deleted count as success on retry (Unknown Message)
        for (const [index, messageId] of messageIds.entries()) {
            // Each message after the first uses one reservation; deleteMessage takes rate-limit retries from the allowance
            if (index > 0) reserved--;
            if (!await discordAPI.deleteMessage(channelId, messageId, requestBudget)) {
                console.error('Discord Delete Failed: API returned false');
                return false;
            }
        }
        return true;
    } catch (error) {
        console.error("Discord Delete Failed:", error);
        return false;
    } finally {
        // On failure part-way, give back the unused reservations
        if (requestBudget) requestBudget.remaining += reserved;
    }
}

// External requests needed to delete the stored object (retries not included); a Discord chunked file deletes one message per chunk
export function countStorageDeleteRequests(img) {
    if (img.metadata?.Channel === 'Discord' && img.metadata?.IsChunked === true) {
        return Math.max(1, parseDiscordChunkMessageIds(img).length);
    }
    return 1;
}

// Parse the message IDs of a Discord chunk record; when the list is incomplete (count differs from TotalChunks, invalid or
// duplicate IDs) return an empty array, which the caller treats as a failed deletion, so the record isn't deleted while
// chunk messages remain
function parseDiscordChunkMessageIds(img) {
    try {
        const chunks = JSON.parse(img.value);
        if (!Array.isArray(chunks) || chunks.length === 0) return [];
        // Old records may have no TotalChunks; a stored count must be a positive integer matching the chunk list
        // (0, strings, booleans etc. count as incomplete)
        const storedCount = img.metadata?.TotalChunks;
        const expectedChunks = storedCount === undefined || storedCount === null ? chunks.length
            : Number.isInteger(storedCount) && storedCount > 0 ? storedCount : NaN;
        const messageIds = chunks.map(chunk => chunk?.messageId);
        const valid = chunks.length === expectedChunks
            && messageIds.every(id => typeof id === 'string' && /^\d+$/.test(id))
            && new Set(messageIds).size === messageIds.length;
        return valid ? messageIds : [];
    } catch {
        return [];
    }
}


// 删除 HuggingFace 渠道的图片
async function deleteHuggingFaceFile(env, img, batch) {
    const db = batch?.db ?? getDatabase(env);
    const hfCredentials = await resolveHuggingFaceCredentials(db, env, img.metadata, batch);
    const token = hfCredentials.token;
    const repo = hfCredentials.repo;
    const filePath = hfCredentials.filePath;
    const isPrivate = hfCredentials.isPrivate || false;

    if (!token || !repo || !filePath) {
        console.warn('HuggingFace file missing required metadata for deletion');
        return false;
    }

    try {
        const huggingfaceAPI = new HuggingFaceAPI(token, repo, isPrivate);
        const success = await huggingfaceAPI.deleteFile(filePath, `Delete ${filePath}`);
        if (!success) {
            console.error('HuggingFace Delete Failed: API returned false');
        }
        return success;
    } catch (error) {
        console.error("HuggingFace Delete Failed:", error);
        return false;
    }
}


// 删除 WebDAV 渠道的图片
async function deleteWebDAVFile(env, img, batch) {
    const filePath = img.metadata?.WebDAVFilePath;

    if (!filePath) {
        console.warn('WebDAV file missing required metadata for deletion');
        return false;
    }

    try {
        const db = batch?.db ?? getDatabase(env);
        const webdavCredentials = await resolveWebDAVCredentials(db, env, img.metadata, batch);
        if (!webdavCredentials.baseUrl) {
            console.warn('WebDAV channel config not found for deletion');
            return false;
        }

        const webdavAPI = new WebDAVAPI(webdavCredentials);
        return await webdavAPI.deleteFile(filePath);
    } catch (error) {
        console.error("WebDAV Delete Failed:", error);
        return false;
    }
}
