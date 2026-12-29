import { runtimeCapabilities } from '../../../../deploy/common/runtime.js';
import { FileDatabaseError, fileDatabaseOperation } from '../../../utils/database/errors.js';
import { usesS3Storage } from '../../../utils/storage/storageRouting.js';
import { createS3Client } from '../../../utils/storage/s3Client.js';
import { deleteFailed, storageFailure, takeExtraRequest } from '../../../utils/storage/deletion.js';
import { DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { mapConcurrent, resolveBatch, runBatch } from "../../../utils/fileBatch.js";
import { purgeFileBatch, purgeCFCache, purgeRandomFileListCache, purgePublicFileListCache } from "../../../utils/purgeCache";
import { fileRemovals } from '../../../utils/database/fileChanges.js';
import { getDatabase } from '../../../utils/databaseAdapter.js';
import { isFileId } from '../../../utils/fileId.js';
import { getSubrequestBudget, isMissingRecord } from '../../../utils/fileExpiryHelpers.js';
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
    const folderRequest = url.searchParams.get('folder') === 'true';
    const mode = url.searchParams.get('force') ?? 'false';
    const force = mode === 'true';
    const sourceIdentity = url.searchParams.get('sourceIdentity');
    const valid = force ? !folderRequest && validIdentity(sourceIdentity) : mode === 'false' && sourceIdentity === null;
    if (!valid) {
        return Response.json({ success: false, error: 'Invalid force delete parameters' }, { status: 400, headers: corsHeaders });
    }

    if (folderRequest) {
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

        const db = getDatabase(env);
        const removals = fileRemovals(db);
        const result = await deleteFile(env, fileId, cdnUrl, url, {
            db, removals, requestBudget: createDeleteRequestBudget(env, 1), force, sourceIdentity,
        });
        if (!result.deleted) {
            return Response.json({
                success: false, error: 'Delete file failed', code: result.code, channel: result.channel, sourceIdentity: result.sourceIdentity,
            }, {
                status: 400, headers: corsHeaders,
            });
        }
        if (!await removals.flush()) throw new Error('File deleted but index update failed');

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

function validIdentity(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function deleteBatch(context, payload) {
    const { force = false, records, folder, fileIds } = payload;
    if (force === false && records === undefined) return runBatch(context, 'delete', payload, deletePage);

    // 仅接受明确选中的文件及其版本。旧版服务端没有 records 参数，会拒绝请求，避免误删原文件。
    if (force !== true || folder !== undefined || fileIds !== undefined) throw new Error('Invalid force delete parameters');
    if (!Array.isArray(records) || !records.length || records.length > 100) throw new Error('Invalid records');
    const identities = new Map();
    for (const item of records) {
        if (!isFileId(item?.fileId) || !validIdentity(item.sourceIdentity) || identities.has(item.fileId)) {
            throw new Error('Invalid file identity');
        }
        identities.set(item.fileId, item.sourceIdentity);
    }
    return deletePage(context, { fileIds: [...identities.keys()], paged: true }, null, identities);
}

// 只对需要人工确认的记录计算指纹，绑定原路径、存储对象和当时的元数据。
async function recordIdentity(fileId, record) {
    const data = JSON.stringify([fileId, record.value, record.metadata]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function deletePage(context, payload, budget, identities) {
    const { env, request } = context;
    const url = new URL(request.url);
    const db = getDatabase(env);
    const { fileIds, nextCursor, hasMore = false } = await resolveBatch(db, env, 'delete', payload);
    const batch = { db, strict: true };
    const removals = fileRemovals(db);
    const requestBudget = createDeleteRequestBudget(env, fileIds.length);
    const details = await mapConcurrent(fileIds, runtimeCapabilities(env).fileConcurrency, async fileId => {
        const result = await deleteFile(env, fileId, null, url, {
            db, removals, requestBudget, batch, force: !!identities, sourceIdentity: identities?.get(fileId),
        });
        return {
            fileId,
            success: result.deleted,
            existed: result.existed,
            error: result.deleted ? '' : 'Delete file failed',
            code: result.code,
            channel: result.channel,
            sourceIdentity: result.sourceIdentity,
            retryable: !identities && !result.deleted && result.existed && !['FILE_CHANGED', 'TOO_MANY_PARTS', 'D1_DAILY_LIMIT', 'D1_WRITE_LIMIT', 'D1_READ_LIMIT'].includes(result.code),
        };
    });
    if (budget && requestBudget) budget.remaining = Math.min(budget.remaining, requestBudget.remaining);
    const deleted = details.filter(item => item.success).map(item => item.fileId);
    const missing = details.filter(item => item.success && !item.existed).map(item => item.fileId);
    const failed = details.filter(item => !item.success).map(({ fileId, error, code }) => ({ fileId, error, code }));
    const indexPending = !await removals.flush();
    if (deleted.length) {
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
// 每个文件已预留一次存储请求。分块删除、失败重试和 HF 路径复核共用剩余额度。
export async function deleteStoredFile(env, fileId, img, options = {}) {
    try {
        if (img.metadata?.Channel === 'CloudflareR2') {
            if (!env.img_r2) return deleteFailed(options, 'STORAGE_CONFIG');
            await env.img_r2.delete(fileId);
        } else if (usesS3Storage(img.metadata)) {
            return await deleteS3File(env, img, options);
        } else if (img.metadata?.Channel === 'Discord') {
            return await deleteDiscordFile(env, img, options);
        } else if (img.metadata?.Channel === 'HuggingFace') {
            return await deleteHuggingFaceFile(env, img, options);
        } else if (img.metadata?.Channel === 'WebDAV') {
            return await deleteWebDAVFile(env, img, options);
        } else if (img.metadata?.Channel && !['Telegram', 'TelegramNew', 'Telegraph', 'External'].includes(img.metadata.Channel)) {
            return deleteFailed(options, 'STORAGE_CONFIG');
        }
        return true;
    } catch (error) {
        if (error instanceof FileDatabaseError) return deleteFailed(options, error.code);
        return deleteFailed(options, storageFailure(error.$metadata?.httpStatusCode ?? error.status));
    }
}

// Pages / Workers 限制单次调用的子请求数，Node 部署无需设限。
export function createDeleteRequestBudget(env, fileCount) {
    if (!Number.isFinite(runtimeCapabilities(env).fileRequestBudget)) return undefined;
    return { remaining: getSubrequestBudget(env) - fileCount };
}

// Core function to delete one file; for options.requestBudget see deleteStoredFile
async function deleteFile(env, fileId, cdnUrl, url, options) {
    if (!isFileId(fileId)) {
        return { deleted: false, existed: false, code: 'INVALID_FILE' };
    }

    try {
        // 读取图片信息
        const { db, removals } = options;
        const img = await fileDatabaseOperation('DATABASE_READ', () => db.getWithMetadata(fileId));

        // 如果文件记录不存在，直接返回成功（幂等删除），标记 existed=false 供调用方区分
        if (isMissingRecord(img)) {
            console.warn(`File ${fileId} not found in database, skipping delete`);
            await removals.remove(fileId, null);
            return { deleted: true, existed: false };
        }

        if (options.force) {
            const unchanged = await recordIdentity(fileId, img) === options.sourceIdentity;
            if (!unchanged || !await fileDatabaseOperation('DATABASE_DELETE', () => removals.remove(fileId, img, { ifUnchanged: true }))) {
                return { deleted: false, existed: true, code: 'FILE_CHANGED' };
            }
        } else {
            if (!await deleteStoredFile(env, fileId, img, options)) {
                const code = options.failureCode || 'STORAGE';
                const result = { deleted: false, existed: true, code };
                if (code === 'STORAGE_RATE_LIMIT') result.channel = img.metadata.Channel;
                if (['STORAGE_UNCONFIRMED', 'STORAGE_CONFIG', 'STORAGE_ACCESS', 'STORAGE_UNAVAILABLE'].includes(code)) {
                    result.sourceIdentity = await recordIdentity(fileId, img);
                }
                return result;
            }

            // Discord 分块删除耗时较长，清理记录前检查是否已被同名上传替换。
            if (img.metadata?.Channel === 'Discord' && img.metadata?.IsChunked === true) {
                const current = await fileDatabaseOperation('DATABASE_READ', () => db.getWithMetadata(fileId));
                if (!isMissingRecord(current) && current.value !== img.value) {
                    return { deleted: false, existed: true, code: 'FILE_CHANGED' };
                }
            }
            if (!await fileDatabaseOperation('DATABASE_DELETE', () => removals.remove(fileId, img))) {
                return { deleted: false, existed: true, code: 'FILE_CHANGED' };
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
        return { deleted: false, existed: true, code: e instanceof FileDatabaseError ? e.code : undefined };
    }
}

// 删除 S3 渠道的图片
async function deleteS3File(env, img, options) {
    const { batch } = options;
    const db = batch?.db ?? getDatabase(env);
    const credentials = await resolveS3Credentials(db, env, img.metadata, batch ?? { strict: true });
    const { bucketName: Bucket, key: Key } = credentials;
    if (!Bucket || !Key || (img.metadata.S3BucketName && img.metadata.S3BucketName !== Bucket)) {
        return deleteFailed(options, 'STORAGE_CONFIG');
    }

    const client = createS3Client(credentials, options.requestBudget ? { maxAttempts: 1 } : {});
    try {
        const result = await client.send(new DeleteObjectCommand({ Bucket, Key }));
        const status = result.$metadata?.httpStatusCode;
        return status === 204 || status === 200 || deleteFailed(options, 'STORAGE_UNCONFIRMED');
    } catch (error) {
        const status = error.$metadata?.httpStatusCode;
        if (error.name === 'NoSuchBucket') return deleteFailed(options, 'STORAGE_CONFIG');
        if (status !== 404) throw error;
        if (error.name === 'NoSuchKey') return true;
        // 普通 404 也可能是桶不存在。用精确前缀最多查一条，不能通过 HEAD 的 404 推断文件缺失。
        if (!takeExtraRequest(options)) return false;
        const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: Key, MaxKeys: 1 }));
        if (page.Contents?.some(item => item.Key === Key)) return deleteFailed(options, 'STORAGE');
        if (page.Name === Bucket && page.Prefix === Key && page.IsTruncated === false
            && page.KeyCount === 0 && !page.Contents?.length) return true;
        return deleteFailed(options, 'STORAGE_UNCONFIRMED');
    }
}

// 删除 Discord 渠道的图片（删除 Discord 消息）
async function deleteDiscordFile(env, img, options) {
    const { batch, requestBudget } = options;
    const db = batch?.db ?? getDatabase(env);
    const discordCredentials = await resolveDiscordCredentials(db, env, img.metadata, batch ?? { strict: true });
    const botToken = discordCredentials.botToken;
    const channelId = discordCredentials.channelId;
    // Chunked files have no DiscordMessageId; each chunk's message ID is in the chunk list in the record value
    const messageIds = img.metadata?.IsChunked === true
        ? parseDiscordChunkMessageIds(img)
        : [discordCredentials.messageId].filter(Boolean);

    if (!botToken || !channelId || messageIds.length === 0
        || (img.metadata.DiscordChannelId && String(img.metadata.DiscordChannelId) !== String(channelId))) {
        return deleteFailed(options, 'STORAGE_CONFIG');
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
        const discordAPI = new DiscordAPI(botToken, discordCredentials.proxyUrl);
        // Delete one by one; any failure keeps the record. Messages already deleted count as success on retry (Unknown Message)
        for (const [index, messageId] of messageIds.entries()) {
            // Each message after the first uses one reservation; deleteMessage takes rate-limit retries from the allowance
            if (index > 0) reserved--;
            if (!await discordAPI.deleteMessage(channelId, messageId, options)) return false;
        }
        return true;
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


async function deleteHuggingFaceFile(env, img, options) {
    const { batch } = options;
    const db = batch?.db ?? getDatabase(env);
    const { token, repo, filePath, isPrivate } = await resolveHuggingFaceCredentials(db, env, img.metadata, batch ?? { strict: true });
    if (!token || !repo || !filePath || (img.metadata.HfRepo && img.metadata.HfRepo !== repo)) {
        return deleteFailed(options, 'STORAGE_CONFIG');
    }
    return new HuggingFaceAPI(token, repo, isPrivate).deleteFile(filePath, `Delete ${filePath}`, options);
}

async function deleteWebDAVFile(env, img, options) {
    const { batch } = options;
    const db = batch?.db ?? getDatabase(env);
    const credentials = await resolveWebDAVCredentials(db, env, img.metadata, batch ?? { strict: true });
    const filePath = img.metadata.WebDAVFilePath;
    if (!credentials.baseUrl || typeof filePath !== 'string' || !isFileId(filePath.replace(/^\/+/, ''))) {
        return deleteFailed(options, 'STORAGE_CONFIG');
    }
    return new WebDAVAPI(credentials).deleteFile(filePath, options);
}
