import { FileDatabaseError, fileDatabaseOperation } from '../utils/database/errors.js';
import { hfBucketAsS3 } from '../utils/storage/storageRouting.js';
import { createS3Client } from '../utils/storage/s3Client.js';
import { userAuthCheck, UnauthorizedResponse } from "../utils/auth/userAuth";
import { fetchUploadConfig, fetchSecurityConfig, fetchPageConfig } from "../utils/sysConfig";
import {
    createResponse, createUploadResponse, saveUploadRecord, uploadDatabaseError, checkUploadFormat, getUploadIp, getUploadIpMetadata, resolveFileExt,
    moderateContent, purgeCDNCache, isBlockedUploadIp, buildUniqueFileId, endUpload, getImageDimensions,
    sanitizeUploadFolder, selectUploadChannel
} from "./uploadTools";
import { getFileTypeCategory, normalizeMimeType, resolveFileType } from "../utils/mimeTypes.js";
import { initializeChunkedUpload, handleChunkUpload, uploadLargeFileToTelegram, handleCleanupRequest } from "./chunkUpload";
import { handleChunkMerge } from "./chunkMerge";
import { TelegramAPI } from "../utils/storage/telegramAPI";
import { DiscordAPI } from "../utils/storage/discordAPI";
import { HuggingFaceAPI } from "../utils/storage/huggingfaceAPI";
import { WebDAVAPI } from "../utils/storage/webdavAPI";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getDatabase } from '../utils/databaseAdapter.js';
import { resolveUploadExpiry } from '../utils/fileExpiryService.js';


export async function onRequest(context) {
    try {
        return await handleUpload(context);
    } catch (error) {
        if (error instanceof FileDatabaseError) return uploadDatabaseError(error);
        throw error;
    }
}

async function handleUpload(context) {
    const { request, env, data } = context;

    // 解析请求的URL，存入 context
    const url = new URL(request.url);
    context.url = url;

    // 鉴权
    const requiredPermission = 'upload';
    if (!await userAuthCheck(env, url, request, requiredPermission)) {
        return UnauthorizedResponse('Unauthorized');
    }

    // IP 封禁始终生效，不依赖文件是否记录上传 IP。
    context.uploadIp = getUploadIp(request);
    if (await isBlockedUploadIp(env, context.uploadIp)) {
        return createResponse('Error: Your IP is blocked', { status: 403 });
    }

    // HF 在分块初始化时就要选定渠道，提前排除容量已满的桶。
    const cleanupRequest = url.searchParams.get('cleanup') === 'true';
    const initChunked = url.searchParams.get('initChunked') === 'true';
    context.securityConfig = data?.securityConfig ?? await fetchSecurityConfig(env);
    const needsQuota = !cleanupRequest && (!initChunked || url.searchParams.get('uploadChannel') === 'huggingface');
    context.uploadConfig = await fileDatabaseOperation('DATABASE_READ', () =>
        fetchUploadConfig(env, needsQuota ? context : null, { throwOnError: true }));

    if (cleanupRequest) {
        const uploadId = url.searchParams.get('uploadId');
        const totalChunks = parseInt(url.searchParams.get('totalChunks')) || 0;
        return await handleCleanupRequest(context, uploadId, totalChunks);
    }

    // 初始化分块上传时，在读取正文前校验有效期。
    if (initChunked) {
        const expiry = await resolveUploadExpiry(context);
        if (expiry.error) {
            return createResponse(expiry.error, { status: 400 });
        }
    }

    // 上传入口只读取一次正文，部署端可按运行时提供兼容解析器。
    try {
        context.formdata = await (data?.parseUploadForm ? data.parseUploadForm(request) : request.formData());
    } catch {
        return createResponse('Error: Invalid upload form', { status: 400 });
    }

    if (initChunked) return initializeChunkedUpload(context);
    if (url.searchParams.get('chunked') === 'true') {
        return url.searchParams.get('merge') === 'true' ? handleChunkMerge(context) : handleChunkUpload(context);
    }
    return processFileUpload(context);
}


// 通用文件上传处理函数
async function processFileUpload(context) {
    const { formdata, url } = context;

    // 获得上传渠道类型
    const urlParamUploadChannel = url.searchParams.get('uploadChannel');
    // 获得指定的渠道名称（可选）
    const urlParamChannelName = url.searchParams.get('channelName');

    // 获取上传文件夹路径
    let uploadFolder = url.searchParams.get('uploadFolder') || '';

    // 路径安全性处理：防止路径穿越和特殊字符注入
    uploadFolder = sanitizeUploadFolder(uploadFolder);

    let uploadChannel = 'TelegramNew';
    switch (urlParamUploadChannel) {
        case 'telegram':
            uploadChannel = 'TelegramNew';
            break;
        case 'cfr2':
            uploadChannel = 'CloudflareR2';
            break;
        case 's3':
            uploadChannel = 'S3';
            break;
        case 'discord':
            uploadChannel = 'Discord';
            break;
        case 'huggingface':
            uploadChannel = 'HuggingFace';
            break;
        case 'webdav':
            uploadChannel = 'WebDAV';
            break;
        case 'external':
            uploadChannel = 'External';
            break;
        default:
            uploadChannel = 'TelegramNew';
            break;
    }

    // 将指定的渠道名称存入 context，供后续上传函数使用
    context.specifiedChannelName = urlParamChannelName || null;

    // 获取文件信息
    const time = new Date().getTime();
    const file = formdata.get('file');
    let fileName = file.name;
    const formatError = checkUploadFormat(fileName, context.uploadConfig);
    if (formatError) return formatError;
    // 部分客户端（同步工具、脚本）不提供有效的 Content-Type，按扩展名兜底推断。
    // 否则图片会被记成 application/octet-stream，导致随机图类型过滤、尺寸提取、
    // 图片处理校验全部失效。
    const fileType = resolveFileType(fileName, file.type);
    const fileSizeBytes = file.size; // 文件大小，单位字节
    const fileSize = (fileSizeBytes / 1024 / 1024).toFixed(2); // 文件大小，单位MB

    // 检查fileType和fileName是否存在
    if (fileType === null || fileType === undefined || fileName === null || fileName === undefined) {
        return createResponse('Error: fileType or fileName is wrong, check the integrity of this file!', { status: 400 });
    }

    // 提取图片尺寸
    let imageDimensions = null;
    if (getFileTypeCategory(fileType) === 'image') {
        try {
            // 统一读取 64KB，足以覆盖 JPEG 的 EXIF 数据和其他格式
            const headerBuffer = await file.slice(0, 65536).arrayBuffer();
            imageDimensions = getImageDimensions(headerBuffer, fileType);
        } catch (error) {
            console.error('Error reading image dimensions:', error);
        }
    }

    // 如果上传文件夹路径为空，尝试从文件名中获取
    if (uploadFolder === '' || uploadFolder === null || uploadFolder === undefined) {
        uploadFolder = fileName.split('/').slice(0, -1).join('/');
        // 对从文件名中提取的路径也进行安全处理
        uploadFolder = sanitizeUploadFolder(uploadFolder);
        // 从文件名中去除路径信息，只保留文件名部分
        fileName = fileName.split('/').pop();
    }
    // uploadFolder 已经过 sanitizeUploadFolder 处理，直接使用
    const normalizedFolder = uploadFolder;

    const metadata = {
        FileName: fileName,
        FileType: fileType,
        FileSize: fileSize,
        FileSizeBytes: fileSizeBytes,
        ...await getUploadIpMetadata(context.uploadIp, context.securityConfig),
        ListType: "None",
        TimeStamp: time,
        Label: "None",
        Directory: normalizedFolder === '' ? '' : normalizedFolder + '/',
        Tags: []
    };

    // 添加图片尺寸信息
    if (imageDimensions) {
        metadata.Width = imageDimensions.width;
        metadata.Height = imageDimensions.height;
    }

    // 文件有效期由后端按设置决定
    const expiry = await resolveUploadExpiry(context);
    if (expiry.error) {
        return createResponse(expiry.error, { status: 400 });
    }
    if (expiry.expiresAt) {
        metadata.ExpiresAt = expiry.expiresAt;
        context.fileExpiresAt = expiry.expiresAt;
    }

    const fileExt = resolveFileExt(fileName, fileType);

    // 构建文件ID
    const fullId = await fileDatabaseOperation('DATABASE_READ', () => buildUniqueFileId(context, fileName, fileType));

    // 获得返回链接格式, default为返回/file/id, full为返回完整链接
    const returnFormat = url.searchParams.get('returnFormat') || 'default';
    let returnLink = '';
    if (returnFormat === 'full') {
        returnLink = `${url.origin}/file/${fullId}`;
    } else {
        returnLink = `/file/${fullId}`;
    }

    // 构建公开访问链接（使用 urlPrefix 配置）
    const pageConfig = await fetchPageConfig(context.env);
    const urlPrefixConfig = pageConfig.config?.find(c => c.id === 'urlPrefix');
    const urlPrefix = urlPrefixConfig?.value || '';
    context.publicUrl = urlPrefix ? `${urlPrefix.replace(/\/+$/, '')}/${fullId}` : '';

    // 只有渠道上传失败才切换渠道。写库失败时文件可能已存在，直接交由入口报告。
    const uploaders = {
        CloudflareR2: uploadFileToCloudflareR2,
        TelegramNew: (ctx, id, info, link) => uploadFileToTelegram(ctx, id, info, fileExt, fileName, fileType, link),
        S3: uploadFileToS3,
        HuggingFace: uploadFileToHuggingFace,
        WebDAV: uploadFileToWebDAV,
        Discord: uploadFileToDiscord,
    };
    if (uploadChannel === 'External') return uploadFileToExternal(context, fullId, metadata, returnLink);

    const autoRetry = url.searchParams.get('autoRetry') !== 'false';
    const channels = [uploadChannel];
    if (autoRetry) {
        channels.push(uploadChannel, ...Object.keys(uploaders).filter(channel => channel !== uploadChannel));
    }
    const errors = {};
    for (const [index, channel] of channels.entries()) {
        if (index === 1) url.searchParams.set('serverCompress', 'false');
        const response = await uploaders[channel](context, fullId, { ...metadata }, returnLink);
        if (response.ok || !autoRetry) return response;
        const key = index === 1 ? channel + '_retry' : channel;
        const prefix = index === 1 ? channel + ' retry - ' : channel;
        errors[key] = 'Error: ' + prefix + await response.text();
    }
    return createResponse(JSON.stringify(errors), { status: 500 });
}

// 通过图床链接审核时，先保存记录供审核服务读取。记录写入之后的错误不能触发渠道重传。
async function finishUpload(context, fullId, metadata, returnLink, reviewViaSite = false) {
    const { env, url } = context;
    const db = getDatabase(env);
    await saveUploadRecord(db, fullId, metadata);
    if (reviewViaSite) {
        const savedAt = Date.now();
        const moderateUrl = `https://${url.hostname}/file/${fullId}`;
        await purgeCDNCache(env, moderateUrl, url);
        const label = await moderateContent(env, moderateUrl);
        if (label !== metadata.Label) {
            const updated = await fileDatabaseOperation('DATABASE_LABEL', () =>
                db.updateUploadLabel(fullId, metadata, label, savedAt));
            if (!updated) throw new FileDatabaseError(new Error('File changed during moderation'), 'FILE_CHANGED');
            metadata.Label = label;
        }
    }
    context.waitUntil(endUpload(context, fullId, metadata));
    return buildUploadResponse(context, returnLink);
}

// 构建上传成功响应，自动附带 publicUrl（如果已配置）
function buildUploadResponse(context, returnLink) {
    const result = { src: returnLink };
    if (context.publicUrl) {
        result.publicUrl = context.publicUrl;
    }
    if (context.fileExpiresAt) {
        result.expiresAt = context.fileExpiresAt;
    }
    return createUploadResponse(context, [result]);
}

// 上传到Cloudflare R2
async function uploadFileToCloudflareR2(context, fullId, metadata, returnLink) {
    const { env, uploadConfig, formdata, specifiedChannelName } = context;

    // 检查R2数据库是否配置
    if (typeof env.img_r2 == "undefined" || env.img_r2 == null || env.img_r2 == "") {
        return createResponse('Error: Please configure R2 database', { status: 500 });
    }

    // 检查 R2 渠道是否启用
    const r2Settings = uploadConfig.cfr2;
    if (!r2Settings.channels || r2Settings.channels.length === 0) {
        return createResponse('Error: No R2 channel provided', { status: 400 });
    }

    // 选择渠道：优先使用指定的渠道名称
    let r2Channel;
    if (specifiedChannelName) {
        r2Channel = r2Settings.channels.find(ch => ch.name === specifiedChannelName);
    }
    if (!r2Channel) {
        r2Channel = r2Settings.channels[0];
    }

    const R2DataBase = env.img_r2;

    // 写入R2数据库
    await R2DataBase.put(fullId, formdata.get('file'), {
        httpMetadata: { contentType: metadata.FileType },
    });

    // 更新metadata
    metadata.Channel = "CloudflareR2";
    metadata.ChannelName = r2Channel.name || "R2_env";

    // 图像审查，采用R2的publicUrl
    const R2PublicUrl = r2Channel.publicUrl;
    let moderateUrl = `${R2PublicUrl}/${fullId}`;
    metadata.Label = await moderateContent(env, moderateUrl);

    return finishUpload(context, fullId, metadata, returnLink);
}


// 上传到 S3（支持自定义端点）
async function uploadFileToS3(context, fullId, metadata, returnLink, bucket) {
    const { uploadConfig, securityConfig, formdata, specifiedChannelName } = context;
    const uploadModerate = securityConfig.upload.moderate;
    const s3Channel = bucket || selectUploadChannel(uploadConfig.s3, specifiedChannelName, { allowFallback: true });
    if (!s3Channel) {
        return createResponse('Error: No S3 channel provided', { status: 400 });
    }

    const { bucketName } = s3Channel;

    // 创建 S3 客户端
    const s3Client = createS3Client(s3Channel);

    // 获取文件
    const file = formdata.get("file");
    if (!file) return createResponse("Error: No file provided", { status: 400 });

    // 转换 Blob 为 Uint8Array
    const arrayBuffer = await file.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);

    const s3FileName = fullId;

    try {
        // S3 上传参数
        const putObjectParams = {
            Bucket: bucketName,
            Key: s3FileName,
            Body: uint8Array, // 直接使用 Blob
            ContentType: metadata.FileType
        };

        // 执行上传
        await s3Client.send(new PutObjectCommand(putObjectParams));

        // 更新 metadata
        metadata.Channel = bucket ? 'HuggingFace' : 'S3';
        metadata.ChannelName = s3Channel.name;
        metadata.S3FileKey = s3FileName;

        return finishUpload(context, fullId, metadata, returnLink, uploadModerate?.enabled);
    } catch (error) {
        return createResponse(`Error: Failed to upload to S3 - ${error.message}`, { status: 500 });
    }
}


// 上传到Telegram
async function uploadFileToTelegram(context, fullId, metadata, fileExt, fileName, fileType, returnLink) {
    const { env, uploadConfig, url, formdata, specifiedChannelName } = context;

    // 选择一个 Telegram 渠道上传
    const tgSettings = uploadConfig.telegram;
    const tgChannels = tgSettings.channels;
    
    let tgChannel;
    // 如果指定了渠道名称，优先使用指定的渠道
    if (specifiedChannelName) {
        tgChannel = tgChannels.find(ch => ch.name === specifiedChannelName);
    }
    // 未指定或未找到指定渠道，使用负载均衡或第一个
    if (!tgChannel) {
        tgChannel = tgSettings.loadBalance.enabled ? tgChannels[Math.floor(Math.random() * tgChannels.length)] : tgChannels[0];
    }
    if (!tgChannel) {
        return createResponse('Error: No Telegram channel provided', { status: 400 });
    }

    const tgBotToken = tgChannel.botToken;
    const tgChatId = tgChannel.chatId;
    const tgProxyUrl = tgChannel.proxyUrl || '';
    const file = formdata.get('file');
    const fileSize = file.size;

    const telegramAPI = new TelegramAPI(tgBotToken, tgProxyUrl);

    // 16MB 分片阈值 (TG Bot getFile download limit: 20MB, leave 4MB safety margin)
    const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB

    if (fileSize > CHUNK_SIZE) {
        // 大文件分片上传
        return await uploadLargeFileToTelegram(context, file, fullId, metadata, fileName, fileType, returnLink, tgBotToken, tgChatId, tgChannel);
    }

    // 由于TG会把gif后缀的文件转为视频，所以需要修改后缀名绕过限制
    if (fileExt === 'gif') {
        const newFileName = fileName.replace(/\.gif$/i, '.jpeg');
        const newFile = new File([formdata.get('file')], newFileName, { type: fileType });
        formdata.set('file', newFile);
    } else if (fileExt === 'webp') {
        const newFileName = fileName.replace(/\.webp$/i, '.jpeg');
        const newFile = new File([formdata.get('file')], newFileName, { type: fileType });
        formdata.set('file', newFile);
    }

    // 选择对应的发送接口
    const fileTypeMap = {
        'image/': { 'url': 'sendPhoto', 'type': 'photo' },
        'video/': { 'url': 'sendVideo', 'type': 'video' },
        'audio/': { 'url': 'sendAudio', 'type': 'audio' },
        'application/pdf': { 'url': 'sendDocument', 'type': 'document' },
    };

    const defaultType = { 'url': 'sendDocument', 'type': 'document' };

    const mimeType = normalizeMimeType(fileType);
    const sendType = Object.keys(fileTypeMap).find(key => mimeType.startsWith(key));
    let sendFunction = sendType ? fileTypeMap[sendType] : defaultType;

    // GIF ICO 等发送接口特殊处理
    if (mimeType === 'image/gif' || mimeType === 'image/webp' || fileExt === 'gif' || fileExt === 'webp') {
        sendFunction = { 'url': 'sendAnimation', 'type': 'animation' };
    } else if (mimeType === 'image/svg+xml' || mimeType === 'image/x-icon') {
        sendFunction = { 'url': 'sendDocument', 'type': 'document' };
    }

    // 根据服务端压缩设置处理接口：从参数中获取serverCompress，如果为false，则使用sendDocument接口
    if (url.searchParams.get('serverCompress') === 'false') {
        sendFunction = { 'url': 'sendDocument', 'type': 'document' };
    }

    // 上传文件到 Telegram
    try {
        const response = await telegramAPI.sendFile(formdata.get('file'), tgChatId, sendFunction.url, sendFunction.type);
        const fileInfo = telegramAPI.getFileInfo(response);
        const filePath = await telegramAPI.getFilePath(fileInfo.file_id);
        const id = fileInfo.file_id;
        // Telegram 可能压缩图片，以实际存储的大小为准。
        metadata.FileSizeBytes = fileInfo.file_size ?? metadata.FileSizeBytes;
        metadata.FileSize = (metadata.FileSizeBytes / 1048576).toFixed(2);

        // 图像审查（使用代理域名或官方域名）
        const moderateDomain = tgProxyUrl ? `https://${tgProxyUrl}` : 'https://api.telegram.org';
        const moderateUrl = `${moderateDomain}/file/bot${tgBotToken}/${filePath}`;
        metadata.Label = await moderateContent(env, moderateUrl);

        metadata.Channel = 'TelegramNew';
        metadata.ChannelName = tgChannel.name;
        metadata.TgFileId = id;
        return finishUpload(context, fullId, metadata, returnLink);
    } catch (error) {
        console.log('Telegram upload error:', error.message);
        return createResponse('upload error, check your environment params about telegram channel!', { status: 400 });
    }
}


// 外链渠道
async function uploadFileToExternal(context, fullId, metadata, returnLink) {
    const { formdata } = context;

    // 直接将外链写入metadata
    metadata.Channel = "External";
    metadata.ChannelName = "External";
    // 从 formdata 中获取外链
    const extUrl = formdata.get('url');
    if (extUrl === null || extUrl === undefined) {
        return createResponse('Error: No url provided', { status: 400 });
    }
    metadata.ExternalLink = extUrl;
    return finishUpload(context, fullId, metadata, returnLink);
}


// 上传到 Discord
async function uploadFileToDiscord(context, fullId, metadata, returnLink) {
    const { env, uploadConfig, formdata, specifiedChannelName } = context;

    // 获取 Discord 渠道配置
    const discordSettings = uploadConfig.discord;
    if (!discordSettings || !discordSettings.channels || discordSettings.channels.length === 0) {
        return createResponse('Error: No Discord channel configured', { status: 400 });
    }

    // 选择渠道：优先使用指定的渠道名称
    const discordChannels = discordSettings.channels;
    let discordChannel;
    if (specifiedChannelName) {
        discordChannel = discordChannels.find(ch => ch.name === specifiedChannelName);
    }
    if (!discordChannel) {
        discordChannel = discordSettings.loadBalance?.enabled
            ? discordChannels[Math.floor(Math.random() * discordChannels.length)]
            : discordChannels[0];
    }

    if (!discordChannel || !discordChannel.botToken || !discordChannel.channelId) {
        return createResponse('Error: Discord channel not properly configured', { status: 400 });
    }

    const file = formdata.get('file');
    const fileSize = file.size;
    const fileName = metadata.FileName;

    // Discord 文件大小限制：Nitro 会员 25MB，免费用户 10MB
    const isNitro = discordChannel.isNitro || false;
    const DISCORD_MAX_SIZE = isNitro ? 25 * 1024 * 1024 : 10 * 1024 * 1024;
    if (fileSize > DISCORD_MAX_SIZE) {
        const limitMB = isNitro ? 25 : 10;
        return createResponse(`Error: File size exceeds Discord limit (${limitMB}MB), please use another channel`, { status: 413 });
    }

    const discordAPI = new DiscordAPI(discordChannel.botToken);

    try {
        // 上传文件到 Discord
        const response = await discordAPI.sendFile(file, discordChannel.channelId, fileName);
        const fileInfo = discordAPI.getFileInfo(response);

        if (!fileInfo) {
            throw new Error('Failed to get file info from Discord response');
        }

        // 更新 metadata
        metadata.Channel = "Discord";
        metadata.ChannelName = discordChannel.name || "Discord_env";
        metadata.FileSizeBytes = fileInfo.file_size ?? metadata.FileSizeBytes;
        metadata.FileSize = (metadata.FileSizeBytes / 1048576).toFixed(2);
        metadata.DiscordMessageId = fileInfo.message_id;
        // 注意：不存储 DiscordAttachmentUrl，因为 Discord 附件 URL 会在约24小时后过期
        // 读取时会通过 API 获取新的 URL

        // 图像审查（使用 Discord CDN URL 或代理 URL）
        let moderateUrl = fileInfo.url;
        if (discordChannel.proxyUrl) {
            moderateUrl = fileInfo.url.replace('https://cdn.discordapp.com', `https://${discordChannel.proxyUrl}`);
        }
        metadata.Label = await moderateContent(env, moderateUrl);

        return finishUpload(context, fullId, metadata, returnLink);
    } catch (error) {
        console.error('Discord upload error:', error.message);
        return createResponse(`Error: Discord upload failed - ${error.message}`, { status: 500 });
    }
}


// 上传到 HuggingFace
async function uploadFileToHuggingFace(context, fullId, sourceMetadata, returnLink) {
    const { env, uploadConfig, formdata, specifiedChannelName, url } = context;

    // 指定的桶已满或停用时，不能把文件写入同组的 Dataset。跨渠道重试时忽略原渠道名。
    const channelName = url.searchParams.get('uploadChannel') === 'huggingface' ? specifiedChannelName : null;
    const hfChannel = selectUploadChannel(uploadConfig.huggingface, channelName);
    const metadata = { ...sourceMetadata };
    if (hfChannel?.storageType === 'bucket') {
        try {
            await HuggingFaceAPI.fromChannel(hfChannel).createRepoIfNotExists();
        } catch (error) {
            return createResponse(error.message, { status: 400 });
        }
        return uploadFileToS3(context, fullId, metadata, returnLink, hfBucketAsS3(hfChannel));
    }

    if (!hfChannel || !hfChannel.token || !hfChannel.repo) {
        console.log('Error: HuggingFace channel not properly configured', {
            hasChannel: !!hfChannel,
            hasToken: !!hfChannel?.token,
            hasRepo: !!hfChannel?.repo
        });
        return createResponse('Error: HuggingFace channel not properly configured', { status: 400 });
    }

    const file = formdata.get('file');
    const fileName = metadata.FileName;
    // 获取前端预计算的 SHA256（如果有）
    const precomputedSha256 = formdata.get('sha256') || null;
    console.log('File to upload:', fileName, 'size:', file?.size, 'precomputed SHA256:', precomputedSha256 ? 'yes' : 'no');

    // 生成唯一标识符前缀（UUID格式），加在文件名前面
    const uniquePrefix = crypto.randomUUID();
    const lastSlashIndex = fullId.lastIndexOf('/');
    const hfFilePath = lastSlashIndex === -1 
        ? `${uniquePrefix}_${fullId}` 
        : `${fullId.substring(0, lastSlashIndex + 1)}${uniquePrefix}_${fullId.substring(lastSlashIndex + 1)}`;
    console.log('HuggingFace file path:', hfFilePath);

    const huggingfaceAPI = new HuggingFaceAPI(hfChannel.token, hfChannel.repo, hfChannel.isPrivate || false);

    try {
        // 上传文件到 HuggingFace（传入预计算的 SHA256）
        console.log('Starting HuggingFace upload...');
        const result = await huggingfaceAPI.uploadFile(file, hfFilePath, `Upload ${fileName}`, precomputedSha256);
        console.log('HuggingFace upload result:', result);

        if (!result.success) {
            throw new Error('Failed to upload file to HuggingFace');
        }

        // 更新 metadata
        metadata.Channel = "HuggingFace";
        metadata.ChannelName = hfChannel.name || "HuggingFace_env";
        delete metadata.S3FileKey;
        metadata.HfFilePath = hfFilePath;

        const review = context.securityConfig.upload?.moderate?.enabled;
        if (review && !hfChannel.isPrivate) metadata.Label = await moderateContent(env, result.fileUrl);
        return finishUpload(context, fullId, metadata, returnLink, review && hfChannel.isPrivate);
    } catch (error) {
        console.error('HuggingFace upload error:', error.message);
        return createResponse(`Error: HuggingFace upload failed - ${error.message}`, { status: 500 });
    }
}


// 上传到 WebDAV
async function uploadFileToWebDAV(context, fullId, metadata, returnLink) {
    const { env, uploadConfig, securityConfig, formdata, specifiedChannelName } = context;

    const webdavSettings = uploadConfig.webdav;
    if (!webdavSettings || !webdavSettings.channels || webdavSettings.channels.length === 0) {
        return createResponse('Error: No WebDAV channel configured', { status: 400 });
    }

    const webdavChannels = webdavSettings.channels;
    let webdavChannel;
    if (specifiedChannelName) {
        webdavChannel = webdavChannels.find(ch => ch.name === specifiedChannelName);
    }
    if (!webdavChannel) {
        webdavChannel = webdavSettings.loadBalance?.enabled
            ? webdavChannels[Math.floor(Math.random() * webdavChannels.length)]
            : webdavChannels[0];
    }

    if (!webdavChannel || !webdavChannel.baseUrl) {
        return createResponse('Error: WebDAV channel not properly configured', { status: 400 });
    }

    const file = formdata.get('file');
    if (!file) {
        return createResponse('Error: No file provided', { status: 400 });
    }

    try {
        const webdavAPI = new WebDAVAPI(webdavChannel);
        await webdavAPI.putFile(fullId, file, metadata.FileType);

        metadata.Channel = "WebDAV";
        metadata.ChannelName = webdavChannel.name || "WebDAV_env";
        metadata.WebDAVFilePath = fullId;
        const webdavPublicUrl = webdavChannel.publicUrl
            ? webdavAPI.buildPublicUrl(fullId, webdavChannel.publicUrl)
            : '';

        const review = securityConfig.upload?.moderate?.enabled;
        if (review && webdavPublicUrl) metadata.Label = await moderateContent(env, webdavPublicUrl);
        return finishUpload(context, fullId, metadata, returnLink, review && !webdavPublicUrl);
    } catch (error) {
        console.error('WebDAV upload error:', error.message);
        return createResponse(`Error: WebDAV upload failed - ${error.message}`, { status: 500 });
    }
}
