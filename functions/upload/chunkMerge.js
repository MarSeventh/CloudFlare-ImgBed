import { FileDatabaseError } from '../utils/database/errors.js';
import { createS3Client } from '../utils/storage/s3Client.js';
/* ========== 分块合并处理 ========== */
import { bindChunkChannel, multipartS3Channel, saveUploadRecord, uploadDatabaseError, createResponse, createUploadResponse, checkUploadFormat, getUploadIpMetadata, selectConsistentChannel, buildUniqueFileId, endUpload, sanitizeUploadFolder } from './uploadTools';
import { listUploadChunks, retryFailedChunks, cleanupUpload } from './chunkUpload';
import { CompleteMultipartUploadCommand } from "@aws-sdk/client-s3";
import { getDatabase } from '../utils/databaseAdapter.js';
import { fetchPageConfig } from '../utils/sysConfig.js';
import { resolveFileType } from '../utils/mimeTypes.js';
import { resolveUploadExpiry } from '../utils/fileExpiryService.js';

// 处理分块合并
export async function handleChunkMerge(context) {
    const { formdata, env } = context;
    const db = getDatabase(env);

    let chunks, uploadChannel, files;
    const uploadId = formdata.get('uploadId');
    try {
        const totalChunks = parseInt(formdata.get('totalChunks'));
        const originalFileName = formdata.get('originalFileName');
        let originalFileType = formdata.get('originalFileType');

        if (!uploadId || !totalChunks || !originalFileName) {
            return createResponse('Error: Missing merge parameters', { status: 400 });
        }

        // 验证上传会话
        const sessionKey = `upload_session_${uploadId}`;
        const sessionData = await db.get(sessionKey);
        if (!sessionData) {
            return createResponse('Error: Invalid or expired upload session', { status: 400 });
        }

        const sessionInfo = JSON.parse(sessionData);
        // 未重复发送类型时沿用会话中的明确类型，再对通用值按文件名兜底。
        originalFileType = resolveFileType(originalFileName, originalFileType || sessionInfo.originalFileType);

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

        // 使用会话中的上传渠道，或者从URL参数获取
        uploadChannel = bindChunkChannel(context, sessionInfo);
        if (uploadChannel === 'webdav') {
            return createResponse('Error: WebDAV channel does not support chunked uploads. Please use non-chunked upload within your Cloudflare request body limit.', { status: 400 });
        }

        // 文件有效期由后端按设置决定（合并请求需携带与初始化时相同的 expire 参数）
        const expiry = await resolveUploadExpiry(context);
        if (expiry.error) {
            return createResponse(expiry.error, { status: 400 });
        }
        context.fileExpiresAt = expiry.expiresAt;

        chunks = await listUploadChunks(db, uploadId, totalChunks);
        await retryFailedChunks(context, db, chunks, uploadId, totalChunks);
        // 超过 999 片时，键名的字典序和分块顺序不同。
        const completed = chunks.filter(chunk => chunk.status === 'completed' && chunk.uploadResult)
            .sort((a, b) => a.index - b.index);
        if (completed.length !== totalChunks) {
            throw new Error(`Only ${completed.length}/${totalChunks} chunks completed successfully`);
        }

        files = await handleChannelBasedMerge(context, uploadId, completed, originalFileName, originalFileType, uploadChannel);

        // 构建公开访问链接（使用 urlPrefix 配置）
        if (files && files.length > 0) {
            const src = files[0].src;
            const fileName = src.startsWith('/file/') ? src.slice(6) : src.split('/file/').pop();
            const pageConfig = await fetchPageConfig(env);
            const urlPrefixConfig = pageConfig.config?.find(c => c.id === 'urlPrefix');
            const urlPrefix = urlPrefixConfig?.value || '';
            if (urlPrefix) {
                files[0].publicUrl = `${urlPrefix.replace(/\/+$/, '')}/${fileName}`;
            }
            if (context.fileExpiresAt) {
                files[0].expiresAt = context.fileExpiresAt;
            }
        }

        return createUploadResponse(context, files);
    } catch (error) {
        if (error instanceof FileDatabaseError) return uploadDatabaseError(error);
        return createResponse(`Error: Failed to merge chunks - ${error.message}`, { status: 500 });
    } finally {
        if (chunks) {
            await cleanupUpload(context, uploadId, chunks, files ? null : uploadChannel)
                .catch(error => console.warn('Upload cleanup failed:', error));
        }
    }
}

async function handleChannelBasedMerge(context, uploadId, completedChunks, originalFileName, originalFileType, uploadChannel) {
    const { url } = context;
    const normalizedFolder = sanitizeUploadFolder(url.searchParams.get('uploadFolder') || '');

    const totalSize = completedChunks.reduce((sum, chunk) => sum + chunk.uploadResult.size, 0);
    const metadata = {
        FileName: originalFileName,
        FileType: originalFileType,
        FileSize: (totalSize / 1048576).toFixed(2),
        FileSizeBytes: totalSize,
        ...await getUploadIpMetadata(context.uploadIp, context.securityConfig),
        ListType: "None",
        TimeStamp: Date.now(),
        Label: "None",
        Directory: normalizedFolder === '' ? '' : normalizedFolder + '/',
        Tags: []
    };
    if (context.fileExpiresAt) {
        metadata.ExpiresAt = context.fileExpiresAt;
    }

    switch (uploadChannel) {
        case 'cfr2': return mergeR2ChunksInfo(context, uploadId, completedChunks, metadata);
        case 's3': return mergeS3ChunksInfo(context, uploadId, completedChunks, metadata);
        case 'telegram': return mergeTelegramChunksInfo(context, uploadId, completedChunks, metadata);
        case 'discord': return mergeDiscordChunksInfo(context, uploadId, completedChunks, metadata);
        default: throw new Error(`Unsupported upload channel: ${uploadChannel}`);
    }
}

// 合并R2分块信息
async function mergeR2ChunksInfo(context, uploadId, completedChunks, metadata) {
    const { env, waitUntil, url, specifiedChannelName } = context;
    const db = getDatabase(env);

    try {
        const R2DataBase = env.img_r2;
        const multipartKey = `multipart_${uploadId}`;

        // 获取multipart info
        const multipartInfoData = await db.get(multipartKey);
        if (!multipartInfoData) {
            throw new Error('Multipart upload info not found');
        }

        const multipartInfo = JSON.parse(multipartInfoData);

        const parts = completedChunks.map(({ uploadResult }) => ({
            etag: uploadResult.etag,
            partNumber: uploadResult.partNumber,
        }));

        // 完成multipart upload
        const multipartUpload = R2DataBase.resumeMultipartUpload(multipartInfo.key, multipartInfo.uploadId);
        await multipartUpload.complete(parts);

        // 使用multipart info中的finalFileId更新metadata
        const finalFileId = multipartInfo.key;
        metadata.Channel = "CloudflareR2";
        // 从 R2 设置中获取渠道名称（优先使用指定的渠道名称）
        const r2Settings = context.uploadConfig.cfr2;
        let r2ChannelName = "R2_env";
        if (specifiedChannelName) {
            const r2Channel = r2Settings.channels?.find(ch => ch.name === specifiedChannelName);
            if (r2Channel) {
                r2ChannelName = r2Channel.name;
            }
        } else if (r2Settings.channels?.[0]?.name) {
            r2ChannelName = r2Settings.channels[0].name;
        }
        metadata.ChannelName = r2ChannelName;

        // 写入数据库
        const changes = await saveUploadRecord(db, finalFileId, metadata);

        // 结束上传
        waitUntil(endUpload(context, finalFileId, metadata, changes));

        // 更新返回链接
        const returnFormat = url.searchParams.get('returnFormat') || 'default';
        let updatedReturnLink = '';
        if (returnFormat === 'full') {
            updatedReturnLink = `${url.origin}/file/${finalFileId}`;
        } else {
            updatedReturnLink = `/file/${finalFileId}`;
        }

        return [{ 'src': updatedReturnLink }];

    } catch (error) {
        if (error instanceof FileDatabaseError) throw error;
        throw new Error(`R2 merge failed: ${error.message}`);
    }
}

// 合并S3分块信息
async function mergeS3ChunksInfo(context, uploadId, completedChunks, metadata) {
    const { env, waitUntil, url } = context;
    const db = getDatabase(env);

    try {
        const s3Channel = multipartS3Channel(context, uploadId);
        const { bucketName } = s3Channel;

        const s3Client = createS3Client(s3Channel);

        const multipartKey = `multipart_${uploadId}`;

        // 获取multipart info
        const multipartInfoData = await db.get(multipartKey);
        if (!multipartInfoData) {
            throw new Error('Multipart upload info not found');
        }

        const multipartInfo = JSON.parse(multipartInfoData);

        const parts = completedChunks.map(({ uploadResult }) => ({
            ETag: uploadResult.etag,
            PartNumber: uploadResult.partNumber,
        }));

        // 完成multipart upload
        await s3Client.send(new CompleteMultipartUploadCommand({
            Bucket: bucketName,
            Key: multipartInfo.key,
            UploadId: multipartInfo.uploadId,
            MultipartUpload: { Parts: parts }
        }));

        // 使用multipart info中的finalFileId更新metadata
        const finalFileId = multipartInfo.key;
        metadata.Channel = context.hfBucket ? 'HuggingFace' : 'S3';
        metadata.ChannelName = s3Channel.name;
        metadata.S3FileKey = finalFileId;

        // 写入数据库
        const changes = await saveUploadRecord(db, finalFileId, metadata);

        // 异步结束上传
        waitUntil(endUpload(context, finalFileId, metadata, changes));

        // 更新返回链接
        const returnFormat = url.searchParams.get('returnFormat') || 'default';
        let updatedReturnLink = '';
        if (returnFormat === 'full') {
            updatedReturnLink = `${url.origin}/file/${finalFileId}`;
        } else {
            updatedReturnLink = `/file/${finalFileId}`;
        }

        return [{ src: updatedReturnLink }];

    } catch (error) {
        if (error instanceof FileDatabaseError) throw error;
        throw new Error(`S3 merge failed: ${error.message}`);
    }
}

// 合并Telegram分块信息
async function mergeTelegramChunksInfo(context, uploadId, completedChunks, metadata) {
    const { env, waitUntil, uploadConfig, url, specifiedChannelName } = context;
    const db = getDatabase(env);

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

        console.log(`Merging Telegram chunks for uploadId: ${uploadId}, selected channel: ${tgChannel.name || 'default'}`);

        // 构建分块信息数组
        const chunks = completedChunks.map(chunk => ({
            index: chunk.index,
            fileId: chunk.uploadResult.fileId,
            size: chunk.uploadResult.size,
            fileName: chunk.uploadResult.fileName
        }));

        // 生成 finalFileId
        const finalFileId = await buildUniqueFileId(context, metadata.FileName, metadata.FileType);

        // 更新metadata
        metadata.Channel = "TelegramNew";
        metadata.ChannelName = tgChannel.name;
        metadata.IsChunked = true;
        metadata.TotalChunks = completedChunks.length;

        // 将分片信息存储到value中
        const chunksData = JSON.stringify(chunks);

        // 写入数据库
        const changes = await saveUploadRecord(db, finalFileId, metadata, chunksData);

        // 异步结束上传
        waitUntil(endUpload(context, finalFileId, metadata, changes));

        // 生成返回链接
        const returnFormat = url.searchParams.get('returnFormat') || 'default';
        let updatedReturnLink = '';
        if (returnFormat === 'full') {
            updatedReturnLink = `${url.origin}/file/${finalFileId}`;
        } else {
            updatedReturnLink = `/file/${finalFileId}`;
        }

        return [{ 'src': updatedReturnLink }];

    } catch (error) {
        if (error instanceof FileDatabaseError) throw error;
        throw new Error(`Telegram merge failed: ${error.message}`);
    }
}

// 合并Discord分块信息
async function mergeDiscordChunksInfo(context, uploadId, completedChunks, metadata) {
    const { env, waitUntil, uploadConfig, url, specifiedChannelName } = context;
    const db = getDatabase(env);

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

        console.log(`Merging Discord chunks for uploadId: ${uploadId}, selected channel: ${discordChannel.name || 'default'}`);

        // 构建分块信息数组（不存储 url 因为会过期，读取时通过 API 获取）
        const chunks = completedChunks.map(chunk => ({
            index: chunk.index,
            messageId: chunk.uploadResult.messageId,
            // 注意：不存储 attachmentId 和 url，它们会在约24小时后过期
            size: chunk.uploadResult.size,
            fileName: chunk.uploadResult.fileName
        }));

        // 生成 finalFileId
        const finalFileId = await buildUniqueFileId(context, metadata.FileName, metadata.FileType);

        // 更新metadata
        metadata.Channel = "Discord";
        metadata.ChannelName = discordChannel.name;
        metadata.IsChunked = true;
        metadata.TotalChunks = completedChunks.length;

        // 将分片信息存储到value中
        const chunksData = JSON.stringify(chunks);

        // 写入数据库
        const changes = await saveUploadRecord(db, finalFileId, metadata, chunksData);

        // 异步结束上传
        waitUntil(endUpload(context, finalFileId, metadata, changes));

        // 生成返回链接
        const returnFormat = url.searchParams.get('returnFormat') || 'default';
        let updatedReturnLink = '';
        if (returnFormat === 'full') {
            updatedReturnLink = `${url.origin}/file/${finalFileId}`;
        } else {
            updatedReturnLink = `/file/${finalFileId}`;
        }

        return [{ 'src': updatedReturnLink }];

    } catch (error) {
        if (error instanceof FileDatabaseError) throw error;
        throw new Error(`Discord merge failed: ${error.message}`);
    }
}
