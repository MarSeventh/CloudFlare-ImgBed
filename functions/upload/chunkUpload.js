import { FileDatabaseError } from '../utils/database/errors.js';
import { HuggingFaceAPI } from '../utils/storage/huggingfaceAPI.js';
import { createS3Client } from '../utils/storage/s3Client.js';
/* ======= 客户端分块上传处理 ======= */
import { saveUploadRecord, uploadDatabaseError, createResponse, selectUploadChannel, bindChunkChannel, multipartS3Channel, checkUploadFormat, selectConsistentChannel, buildUniqueFileId, endUpload } from './uploadTools';
import { TelegramAPI } from '../utils/storage/telegramAPI';
import { DiscordAPI } from '../utils/storage/discordAPI';
import { CreateMultipartUploadCommand, UploadPartCommand, AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { mapConcurrent } from '../utils/fileBatch.js';
import { getDatabase } from '../utils/databaseAdapter.js';
import { fetchPageConfig } from '../utils/sysConfig.js';
import { resolveFileType } from '../utils/mimeTypes.js';

// 初始化分块上传
export async function initializeChunkedUpload(context) {
    const { formdata, env, url } = context;
    const db = getDatabase(env);

    try {
        const originalFileName = formdata.get('originalFileName');
        const originalFileType = resolveFileType(originalFileName, formdata.get('originalFileType'));
        const totalChunks = parseInt(formdata.get('totalChunks'));

        if (!originalFileName || !originalFileType || !Number.isSafeInteger(totalChunks) || totalChunks < 1) {
            return createResponse('Error: Missing initialization parameters', { status: 400 });
        }

        const formatError = checkUploadFormat(originalFileName, context.uploadConfig);
        if (formatError) return formatError;

        // 生成唯一的 uploadId
        const timestamp = Date.now();
        const random = Math.random().toString(36).slice(2, 11);
        const uploadId = `upload_${timestamp}_${random}`;

        // 获取上传渠道
        const uploadChannel = url.searchParams.get('uploadChannel') || 'telegram';
        if (uploadChannel === 'webdav') {
            return createResponse('Error: WebDAV channel does not support chunked uploads. Please use non-chunked upload within your Cloudflare request body limit.', { status: 400 });
        }
        // 获取指定的渠道名称
        let channelName = url.searchParams.get('channelName') || '';
        if (uploadChannel === 'huggingface') {
            const channel = selectUploadChannel(context.uploadConfig.huggingface, channelName);
            if (!channel) return createResponse('No Hugging Face channel available.', { status: 400 });
            channelName = channel.name;
            // Dataset 通过 LFS 直传，无需在数据库创建分块会话。
            if (channel.storageType !== 'bucket') {
                return createResponse(JSON.stringify({ success: true, storageType: 'dataset', channelName }), {
                    headers: { 'Content-Type': 'application/json' }
                });
            }
            await HuggingFaceAPI.fromChannel(channel).createRepoIfNotExists();
        }

        // 存储上传会话信息
        const sessionInfo = {
            uploadId,
            originalFileName,
            originalFileType,
            totalChunks,
            uploadChannel,
            channelName,
            status: 'initialized',
            createdAt: timestamp,
            expiresAt: timestamp + 3600000 // 1小时过期
        };

        // 保存会话信息
        const sessionKey = `upload_session_${uploadId}`;
        await db.put(sessionKey, JSON.stringify(sessionInfo), {
            expirationTtl: 3600 // 1小时过期
        });

        return createResponse(JSON.stringify({
            success: true,
            uploadId,
            message: 'Chunked upload initialized successfully',
            sessionInfo: {
                uploadId,
                originalFileName,
                totalChunks,
                uploadChannel,
                channelName
            }
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        });

    } catch (error) {
        return createResponse(`Error: Failed to initialize chunked upload - ${error.message}`, { status: 500 });
    }
}

// 处理客户端分块上传
export async function handleChunkUpload(context) {
    const { env, formdata, url, waitUntil } = context;
    const db = getDatabase(env);

    try {
        const chunk = formdata.get('file');
        const chunkIndex = parseInt(formdata.get('chunkIndex'));
        const totalChunks = parseInt(formdata.get('totalChunks'));
        const uploadId = formdata.get('uploadId');
        const originalFileName = formdata.get('originalFileName');
        const originalFileType = resolveFileType(originalFileName, formdata.get('originalFileType'));

        if (!chunk || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks || !totalChunks || !uploadId || !originalFileName || !originalFileType) {
            return createResponse('Error: Missing chunk upload parameters', { status: 400 });
        }

        // 验证上传会话
        const sessionKey = `upload_session_${uploadId}`;
        const sessionData = await db.get(sessionKey);
        if (!sessionData) {
            return createResponse('Error: Invalid or expired upload session', { status: 400 });
        }

        const sessionInfo = JSON.parse(sessionData);

        // 验证会话信息
        if (sessionInfo.originalFileName !== originalFileName ||
            sessionInfo.totalChunks !== totalChunks) {
            return createResponse('Error: Session parameters mismatch', { status: 400 });
        }

        const formatError = checkUploadFormat(sessionInfo.originalFileName, context.uploadConfig);
        if (formatError) return formatError;

        // 检查会话是否过期
        if (Date.now() > sessionInfo.expiresAt) {
            return createResponse('Error: Upload session expired', { status: 410 });
        }

        // 获取上传渠道
        const uploadChannel = bindChunkChannel(context, sessionInfo);
        if (uploadChannel === 'webdav') {
            return createResponse('Error: WebDAV channel does not support chunked uploads. Please use non-chunked upload within your Cloudflare request body limit.', { status: 400 });
        }
        // 分块请求同步等待存储端结果。只写最终状态，避免短时间内重复写同一个 KV 键。
        const chunkKey = chunkKeyFor(uploadId, chunkIndex);
        const chunkData = await chunk.arrayBuffer();
        const metadata = {
            uploadId,
            chunkIndex,
            totalChunks,
            originalFileName,
            originalFileType,
            uploadChannel
        };

        const result = await uploadChunkToStorageWithTimeout(context, db, chunkKey, chunkData, metadata);
        // 不保留分块内容的数据库需要客户端重发失败的分块。
        if (!result && !db.storesChunkData) {
            return createResponse('Error: Failed to upload chunk', { status: 500 });
        }

        return createResponse(JSON.stringify({
            success: true,
            message: `Chunk ${chunkIndex + 1}/${totalChunks} received and being uploaded`,
            uploadId,
            chunkIndex
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        });

    } catch (error) {
        return createResponse(`Error: Failed to upload chunk - ${error.message}`, { status: 500 });
    }
}

// 处理清理请求
export async function handleCleanupRequest(context, uploadId, totalChunks) {
    try {
        if (!uploadId) {
            return createResponse(JSON.stringify({
                error: 'Missing uploadId parameter'
            }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }

        // 强制清理所有相关数据
        await forceCleanupUpload(context, uploadId, totalChunks);

        return createResponse(JSON.stringify({
            success: true,
            message: `Cleanup completed for upload ${uploadId}`,
            uploadId: uploadId,
            cleanedChunks: totalChunks
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        });

    } catch (error) {
        return createResponse(JSON.stringify({
            error: `Cleanup failed: ${error.message}`,
            uploadId: uploadId
        }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
}

/* ======= 单个分块上传到不同渠道的存储端 ======= */

// 只在存储端上传成功后写入完成状态，避免超时后异步覆盖重试结果。
async function uploadChunkToStorageWithTimeout(context, db, key, data, metadata, maxRetries = 3, timeout = 180000) {
    let timer;
    let uploadResult;
    try {
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Upload timeout')), timeout);
        });
        uploadResult = await Promise.race([uploadChunkToStorage(context, data, metadata, maxRetries), deadline]);
    } catch (error) {
        await db.putUploadChunk(key, data, {
            ...metadata,
            status: error.message === 'Upload timeout' ? 'timeout' : 'failed',
            error: error.message,
            failedTime: Date.now()
        });
        return null;
    } finally {
        clearTimeout(timer);
    }

    await db.putUploadChunk(key, '', { ...metadata, status: 'completed', uploadResult, completedTime: Date.now() });
    return uploadResult;
}

async function uploadChunkToStorage(context, chunkData, chunkMetadata, maxRetries) {
    const { chunkIndex, totalChunks, uploadId, originalFileName, originalFileType, uploadChannel } = chunkMetadata;
    for (let retry = 0; retry < maxRetries; retry++) {
        // 根据渠道上传分块
        let uploadResult = null;

        if (uploadChannel === 'cfr2') {
            uploadResult = await uploadSingleChunkToR2Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
        } else if (uploadChannel === 's3') {
            uploadResult = await uploadSingleChunkToS3Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
        } else if (uploadChannel === 'telegram') {
            uploadResult = await uploadSingleChunkToTelegram(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
        } else if (uploadChannel === 'discord') {
            uploadResult = await uploadSingleChunkToDiscord(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType);
        }
        if (uploadResult?.success) return uploadResult;
        if (retry === maxRetries - 1) throw new Error(uploadResult?.error || 'Chunk upload failed');
    }
}

// 首片重试时沿用原来的上传会话，否则先上传成功的其他分块将无法合并。
async function getMultipartInfo(db, uploadId, chunkIndex, create) {
    const key = `multipart_${uploadId}`;
    for (let attempt = 0; attempt < 30; attempt++) {
        const stored = await db.get(key);
        if (stored) return JSON.parse(stored);
        if (chunkIndex === 0) {
            const info = await create();
            await db.put(key, JSON.stringify(info), { expirationTtl: 3600 });
            return info;
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw new Error('Multipart upload not initialized after waiting');
}

// 上传单个分块到R2 (Multipart Upload)
async function uploadSingleChunkToR2Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { env, uploadConfig } = context;
    const db = getDatabase(env);

    try {
        const r2Settings = uploadConfig.cfr2;
        if (!r2Settings.channels || r2Settings.channels.length === 0) {
            return { success: false, error: 'No R2 channel provided' };
        }

        const R2DataBase = env.img_r2;
        const multipartInfo = await getMultipartInfo(db, uploadId, chunkIndex, async () => {
            const key = await buildUniqueFileId(context, originalFileName, originalFileType);
            const upload = await R2DataBase.createMultipartUpload(key, {
                httpMetadata: { contentType: originalFileType },
            });
            return { uploadId: upload.uploadId, key };
        });

        const multipartUpload = R2DataBase.resumeMultipartUpload(multipartInfo.key, multipartInfo.uploadId);
        const uploadedPart = await multipartUpload.uploadPart(chunkIndex + 1, chunkData);

        if (!uploadedPart || !uploadedPart.etag) {
            throw new Error(`Failed to upload part ${chunkIndex + 1} to R2`);
        }

        return {
            success: true,
            partNumber: chunkIndex + 1,
            etag: uploadedPart.etag,
            size: chunkData.byteLength,
            uploadTime: Date.now(),
            multipartUploadId: multipartInfo.uploadId,
            key: multipartInfo.key
        };

    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到S3 (Multipart Upload)
async function uploadSingleChunkToS3Multipart(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const s3Channel = multipartS3Channel(context, uploadId);
        if (!s3Channel) {
            return { success: false, error: 'No S3 channel provided' };
        }

        const { bucketName } = s3Channel;

        const s3Client = createS3Client(s3Channel);

        const multipartInfo = await getMultipartInfo(db, uploadId, chunkIndex, async () => {
            const key = await buildUniqueFileId(context, originalFileName, originalFileType);
            const upload = await s3Client.send(new CreateMultipartUploadCommand({
                Bucket: bucketName,
                Key: key,
                ContentType: originalFileType || 'application/octet-stream'
            }));
            return { uploadId: upload.UploadId, key };
        });

        // 上传分块
        const uploadResponse = await s3Client.send(new UploadPartCommand({
            Bucket: bucketName,
            Key: multipartInfo.key,
            PartNumber: chunkIndex + 1,
            UploadId: multipartInfo.uploadId,
            Body: new Uint8Array(chunkData)
        }));

        if (!uploadResponse || !uploadResponse.ETag) {
            throw new Error(`Failed to upload part ${chunkIndex + 1} to S3`);
        }

        return {
            success: true,
            partNumber: chunkIndex + 1,
            etag: uploadResponse.ETag,
            size: chunkData.byteLength,
            uploadTime: Date.now(),
            s3Channel: s3Channel.name,
            multipartUploadId: multipartInfo.uploadId,
            key: multipartInfo.key
        };

    } catch (error) {
        console.error(`S3 chunk upload error (chunk ${chunkIndex}):`, error.message, error.name, error.$metadata);
        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到Telegram
async function uploadSingleChunkToTelegram(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { uploadConfig, specifiedChannelName } = context;

    try {
        const tgSettings = uploadConfig.telegram;
        const tgChannels = tgSettings.channels;
        
        // 优先使用指定的渠道名称
        let tgChannel;
        if (specifiedChannelName) {
            tgChannel = tgChannels.find(ch => ch.name === specifiedChannelName);
        }
        if (!tgChannel) {
            tgChannel = selectConsistentChannel(tgChannels, uploadId, tgSettings.loadBalance.enabled);
        }

        console.log(`Uploading Telegram chunk ${chunkIndex} for uploadId: ${uploadId}, selected channel: ${tgChannel.name || 'default'}`);

        if (!tgChannel) {
            return { success: false, error: 'No Telegram channel provided' };
        }

        const tgBotToken = tgChannel.botToken;
        const tgChatId = tgChannel.chatId;
        const tgProxyUrl = tgChannel.proxyUrl || '';

        // 创建分块文件名
        const chunkFileName = `${originalFileName}.part${chunkIndex.toString().padStart(3, '0')}`;
        const chunkBlob = new Blob([chunkData], { type: 'application/octet-stream' });

        // 上传分块到Telegram（支持代理域名）
        const chunkInfo = await uploadChunkToTelegramWithRetry(
            tgBotToken,
            tgChatId,
            tgProxyUrl,
            chunkBlob,
            chunkFileName,
            chunkIndex,
            totalChunks, // 传入正确的totalChunks
            2 // maxRetries
        );

        if (!chunkInfo) {
            return { success: false, error: 'Failed to upload chunk to Telegram' };
        }

        return {
            success: true,
            fileId: chunkInfo.file_id,
            size: chunkInfo.file_size,
            fileName: chunkFileName,
            uploadTime: Date.now(),
            tgChannel: tgChannel.name
        };

    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

// 上传单个分块到Discord
async function uploadSingleChunkToDiscord(context, chunkData, chunkIndex, totalChunks, uploadId, originalFileName, originalFileType) {
    const { uploadConfig, specifiedChannelName } = context;

    try {
        const discordSettings = uploadConfig.discord;
        const discordChannels = discordSettings.channels;
        
        // 优先使用指定的渠道名称
        let discordChannel;
        if (specifiedChannelName) {
            discordChannel = discordChannels.find(ch => ch.name === specifiedChannelName);
        }
        if (!discordChannel) {
            discordChannel = selectConsistentChannel(discordChannels, uploadId, discordSettings.loadBalance?.enabled);
        }

        console.log(`Uploading Discord chunk ${chunkIndex} for uploadId: ${uploadId}, selected channel: ${discordChannel.name || 'default'}`);

        if (!discordChannel) {
            return { success: false, error: 'No Discord channel provided' };
        }

        const botToken = discordChannel.botToken;
        const channelId = discordChannel.channelId;

        // 创建分块文件名
        const chunkFileName = `${originalFileName}.part${chunkIndex.toString().padStart(3, '0')}`;
        const chunkBlob = new Blob([chunkData], { type: 'application/octet-stream' });

        // 上传分块到Discord（带重试）
        const chunkInfo = await uploadChunkToDiscordWithRetry(
            botToken,
            channelId,
            chunkBlob,
            chunkFileName,
            chunkIndex,
            totalChunks,
            2 // maxRetries
        );

        if (!chunkInfo) {
            return { success: false, error: 'Failed to upload chunk to Discord' };
        }

        return {
            success: true,
            messageId: chunkInfo.message_id,
            // 注意：不存储 attachmentId 和 url，因为它们会在约24小时后过期
            // 读取时会通过 messageId 获取新的 URL
            size: chunkInfo.file_size,
            fileName: chunkFileName,
            uploadTime: Date.now(),
            discordChannel: discordChannel.name
        };

    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

// 将每个分块上传至Discord，支持失败重试和 rate limit 处理
async function uploadChunkToDiscordWithRetry(botToken, channelId, chunkBlob, chunkFileName, chunkIndex, totalChunks, maxRetries = 2) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const discordAPI = new DiscordAPI(botToken);

            const response = await discordAPI.sendFile(chunkBlob, channelId, chunkFileName);

            if (!response || !response.id) {
                throw new Error('Invalid Discord response');
            }

            const fileInfo = discordAPI.getFileInfo(response);
            if (!fileInfo) {
                throw new Error('Failed to extract file info from response');
            }

            return fileInfo;

        } catch (error) {
            console.warn(`Discord chunk ${chunkIndex} upload attempt ${attempt + 1} failed:`, error.message);

            // 检查是否是 rate limit (429)
            if (error.message && error.message.includes('429')) {
                // 从错误消息中提取 retry_after，或使用默认值
                const retryAfter = 5000; // 默认等待 5 秒
                console.log(`Discord rate limited, waiting ${retryAfter}ms...`);
                await new Promise(resolve => setTimeout(resolve, retryAfter));
                continue; // 不计入重试次数
            }

            if (attempt === maxRetries - 1) {
                return null; // 最后一次尝试也失败了
            }

            // 指数退避延迟
            await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
    }

    return null;
}

/* ======== 分块合并时与上传相关的工具函数 ======= */

function chunkKeyFor(uploadId, index) {
    return `chunk_${uploadId}_${String(index).padStart(3, '0')}`;
}

// 列表已包含元数据，无需逐个读回分块内容。
export async function listUploadChunks(db, uploadId, totalChunks) {
    const chunks = [];
    let cursor;
    do {
        const page = await db.list({ prefix: `chunk_${uploadId}_`, cursor, limit: 500 });
        for (const { name, metadata } of page.keys) {
            const index = metadata?.chunkIndex;
            if (metadata?.uploadId !== uploadId || !Number.isInteger(index) || index < 0 || index >= totalChunks ||
                name !== chunkKeyFor(uploadId, index)) continue;
            chunks.push({ key: name, index, status: metadata.status, uploadResult: metadata.uploadResult });
        }
        cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    return chunks;
}

export async function retryFailedChunks(context, db, chunks, uploadId, totalChunks) {
    if (!db.storesChunkData) return;
    // KV 列表可能还没同步最近的写入。只补查少量缺项，避免按请求中的总数无限读取。
    const pending = chunks.filter(chunk => chunk.status !== 'completed');
    if (chunks.length < totalChunks && totalChunks - chunks.length <= 20) {
        const listed = new Set(chunks.map(chunk => chunk.index));
        for (let index = 0; index < totalChunks; index++) {
            if (!listed.has(index)) pending.push({ index, key: chunkKeyFor(uploadId, index), status: 'missing' });
        }
    }
    await mapConcurrent(pending, 3, async chunk => {
        const record = await db.getWithMetadata(chunk.key, { type: 'arrayBuffer' });
        if (record?.metadata?.uploadId !== uploadId || record.metadata.chunkIndex !== chunk.index) return;
        const { metadata, value } = record;
        if (chunk.status === 'missing') chunks.push(chunk);
        chunk.status = metadata.status;
        chunk.uploadResult = metadata.uploadResult;
        const timedOut = metadata.status === 'uploading' && Date.now() > metadata.timeoutThreshold;
        if (!timedOut && metadata.status !== 'failed' && metadata.status !== 'timeout') return;
        if (!value?.byteLength) return;

        const result = await uploadChunkToStorageWithTimeout(context, db, chunk.key, value, metadata, 5, 60000);
        if (result) {
            chunk.status = 'completed';
            chunk.uploadResult = result;
        }
    });
}

// 清理失败的multipart upload
async function cleanupFailedMultipartUploads(context, uploadId, uploadChannel) {
    const { env } = context;
    const db = getDatabase(env);

    try {
        const multipartKey = `multipart_${uploadId}`;
        const multipartInfoData = await db.get(multipartKey);

        if (!multipartInfoData) {
            return; // 没有multipart upload需要清理
        }

        const multipartInfo = JSON.parse(multipartInfoData);

        if (uploadChannel === 'cfr2') {
            // 清理R2 multipart upload
            const R2DataBase = env.img_r2;
            const multipartUpload = R2DataBase.resumeMultipartUpload(multipartInfo.key, multipartInfo.uploadId);
            await multipartUpload.abort();

        } else if (uploadChannel === 's3') {
            // 清理S3 multipart upload
            const s3Channel = multipartS3Channel(context, uploadId);
            if (s3Channel) {
                const { bucketName } = s3Channel;

                const s3Client = createS3Client(s3Channel);

                await s3Client.send(new AbortMultipartUploadCommand({
                    Bucket: bucketName,
                    Key: multipartInfo.key,
                    UploadId: multipartInfo.uploadId
                }));
            }
        }

        console.log(`Cleaned up failed multipart upload for ${uploadId}`);

    } catch (error) {
        console.error(`Failed to cleanup multipart upload for ${uploadId}:`, error);
    }
}


// 失败时先中止存储端上传，再删除本地的 multipart 信息。
export async function cleanupUpload(context, uploadId, chunks, failedChannel) {
    const db = getDatabase(context.env);
    if (failedChannel === 'cfr2' || failedChannel === 's3') {
        await cleanupFailedMultipartUploads(context, uploadId, failedChannel);
    }
    await Promise.all([
        db.deleteUploadChunks(chunks.map(chunk => chunk.key)),
        db.delete(`multipart_${uploadId}`),
        db.delete(`upload_session_${uploadId}`),
    ]);
}

async function forceCleanupUpload(context, uploadId, totalChunks) {
    const db = getDatabase(context.env);
    const session = JSON.parse(await db.get(`upload_session_${uploadId}`));
    const channel = session ? bindChunkChannel(context, session) : 'cfr2';
    const chunks = await listUploadChunks(db, uploadId, session?.totalChunks ?? totalChunks);
    await cleanupUpload(context, uploadId, chunks, channel);
}

/* ======= 单个大文件分块上传到 Telegram ======= */
export async function uploadLargeFileToTelegram(context, file, fullId, metadata, fileName, fileType, returnLink, tgBotToken, tgChatId, tgChannel) {
    const { env, waitUntil } = context;
    const db = getDatabase(env);

    const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB (TG Bot getFile download limit: 20MB, leave 4MB safety margin)
    const fileSize = file.size;
    const totalChunks = Math.ceil(fileSize / CHUNK_SIZE);

    // 为了避免CPU超时，限制最大分片数（考虑Cloudflare Worker的CPU时间限制）
    if (totalChunks > 50) {
        return createResponse('Error: File too large (exceeds 1GB limit)', { status: 413 });
    }

    const chunks = [];
    const uploadedChunks = [];

    try {
        // 分片上传，每10个分片做一次微小延迟以避免CPU超时
        for (let i = 0; i < totalChunks; i++) {
            const start = i * CHUNK_SIZE;
            const end = Math.min(start + CHUNK_SIZE, fileSize);
            const chunkBlob = file.slice(start, end);

            // 生成分片文件名
            const chunkFileName = `${fileName}.part${i.toString().padStart(3, '0')}`;

            // 上传分片（带重试机制）
            const tgProxyUrl = tgChannel.proxyUrl || '';
            const chunkInfo = await uploadChunkToTelegramWithRetry(
                tgBotToken,
                tgChatId,
                tgProxyUrl,
                chunkBlob,
                chunkFileName,
                i,
                totalChunks
            );

            if (!chunkInfo) {
                throw new Error(`Failed to upload chunk ${i + 1}/${totalChunks} after retries`);
            }

            // 验证分片信息完整性
            if (!chunkInfo.file_id || !chunkInfo.file_size) {
                throw new Error(`Invalid chunk info for chunk ${i + 1}/${totalChunks}`);
            }

            chunks.push({
                index: i,
                fileId: chunkInfo.file_id,
                size: chunkInfo.file_size,
                fileName: chunkFileName
            });

            uploadedChunks.push(chunkInfo.file_id);

            // 每10个分片检查一下，添加微小延迟避免CPU限制
            if (i > 0 && i % 10 === 0) {
                await new Promise(resolve => setTimeout(resolve, 50)); // 50ms延迟
            }
        }

        // 所有分片上传成功，更新metadata
        metadata.Channel = "TelegramNew";
        metadata.ChannelName = tgChannel.name;
        metadata.IsChunked = true;
        metadata.TotalChunks = totalChunks;
        metadata.FileSize = (fileSize / 1024 / 1024).toFixed(2);


        // 将分片信息存储到value中
        const chunksData = JSON.stringify(chunks);

        // 验证分片完整性
        if (chunks.length !== totalChunks) {
            throw new Error(`Chunk count mismatch: expected ${totalChunks}, got ${chunks.length}`);
        }

        // 写入最终的数据库记录，分片信息作为value
        await saveUploadRecord(db, fullId, metadata, chunksData);

        // 异步结束上传
        waitUntil(endUpload(context, fullId, metadata));

        // 构建公开访问链接（使用 urlPrefix 配置）
        const pageConfig = await fetchPageConfig(env);
        const urlPrefixConfig = pageConfig.config?.find(c => c.id === 'urlPrefix');
        const urlPrefix = urlPrefixConfig?.value || '';
        const responseBody = [{ 'src': returnLink }];
        if (urlPrefix) {
            responseBody[0].publicUrl = `${urlPrefix.replace(/\/+$/, '')}/${fullId}`;
        }
        if (metadata.ExpiresAt) {
            responseBody[0].expiresAt = metadata.ExpiresAt;
        }

        return createResponse(
            JSON.stringify(responseBody),
            {
                status: 200,
                headers: {
                    'Content-Type': 'application/json',
                }
            }
        );

    } catch (error) {
        if (error instanceof FileDatabaseError) return uploadDatabaseError(error);
        return createResponse(`Telegram Channel Error: Large file upload failed - ${error.message}`, { status: 500 });
    }
}

// 将每个分块上传至Telegram，支持失败重试（支持代理域名）
async function uploadChunkToTelegramWithRetry(tgBotToken, tgChatId, tgProxyUrl, chunkBlob, chunkFileName, chunkIndex, totalChunks, maxRetries = 2) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const tgAPI = new TelegramAPI(tgBotToken, tgProxyUrl);

            const caption = `Part ${chunkIndex + 1}/${totalChunks}`;

            const response = await tgAPI.sendFile(chunkBlob, tgChatId, 'sendDocument', 'document', caption, chunkFileName);
            if (!response.ok) {
                throw new Error(response.description || 'Telegram API error');
            }

            const fileInfo = tgAPI.getFileInfo(response);
            if (!fileInfo) {
                throw new Error('Failed to extract file info from response');
            }

            return fileInfo;

        } catch (error) {
            console.warn(`Chunk ${chunkIndex} upload attempt ${attempt + 1} failed:`, error.message);

            if (attempt === maxRetries - 1) {
                return null; // 最后一次尝试也失败了
            }

            // 减少重试等待时间以节省CPU时间
            await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
    }

    return null;
}
