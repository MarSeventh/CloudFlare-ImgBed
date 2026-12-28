/**
 * 渠道凭据解析工具
 * 负责从当前渠道配置解析读取、删除、移动等操作需要的真实凭据
 */
import { findConfiguredChannel, loadChannelConfig } from './channelConfig.js';
import { hfBucketAsS3 } from '../storage/storageRouting.js';
import { normalizeWebDAVHeaders } from '../storage/webdavAPI.js';

/* ========== 主要函数 ========== */

// 解析 S3 渠道凭据，并保留文件对象 key
export async function resolveS3Credentials(db, env, metadata = {}, batch) {
  const hf = metadata.Channel === 'HuggingFace';
  const channel = await loadConfiguredChannel(db, env, hf ? 'huggingface' : 's3', metadata, batch);
  if (hf && channel?.storageType === 'bucket') {
    return { source: 'config', ...hfBucketAsS3(channel), key: metadata.S3FileKey };
  }
  if (!hf && channel) {
    return {
      source: 'config',
      endpoint: channel.endpoint,
      region: channel.region || 'auto',
      bucketName: channel.bucketName,
      pathStyle: channel.pathStyle || false,
      accessKeyId: channel.accessKeyId,
      secretAccessKey: channel.secretAccessKey,
      cdnDomain: channel.cdnDomain || '',
      userAgent: channel.userAgent || '',
      key: metadata.S3FileKey,
    };
  }

  return missingCredentials({
    endpoint: '',
    region: 'auto',
    bucketName: '',
    pathStyle: false,
    accessKeyId: '',
    secretAccessKey: '',
    cdnDomain: '',
    userAgent: '',
    key: metadata.S3FileKey,
  });
}

// 解析 Telegram 渠道凭据，并保留文件 ID
export async function resolveTelegramCredentials(db, env, metadata = {}) {
  const channel = await loadConfiguredChannel(db, env, 'telegram', metadata);
  if (channel) {
    return {
      source: 'config',
      botToken: channel.botToken,
      chatId: channel.chatId,
      proxyUrl: channel.proxyUrl || '',
      fileId: metadata.TgFileId,
    };
  }

  return missingCredentials({
    botToken: '',
    chatId: '',
    proxyUrl: '',
    fileId: metadata.TgFileId,
  });
}

// 解析 Discord 渠道凭据，并保留消息 ID
export async function resolveDiscordCredentials(db, env, metadata = {}, batch) {
  const channel = await loadConfiguredChannel(db, env, 'discord', metadata, batch);
  if (channel) {
    return {
      source: 'config',
      botToken: channel.botToken,
      channelId: channel.channelId,
      proxyUrl: channel.proxyUrl || '',
      messageId: metadata.DiscordMessageId,
    };
  }

  return missingCredentials({
    botToken: '',
    channelId: '',
    proxyUrl: '',
    messageId: metadata.DiscordMessageId,
  });
}

// 解析 HuggingFace 渠道凭据，并保留仓库内文件路径
export async function resolveHuggingFaceCredentials(db, env, metadata = {}, batch) {
  const channel = await loadConfiguredChannel(db, env, 'huggingface', metadata, batch);
  if (channel) {
    return {
      source: 'config',
      token: channel.token,
      repo: channel.repo,
      isPrivate: channel.isPrivate || false,
      filePath: metadata.HfFilePath,
    };
  }

  return missingCredentials({
    token: '',
    repo: '',
    isPrivate: false,
    filePath: metadata.HfFilePath,
  });
}

// 解析 WebDAV 渠道凭据，并规范化自定义请求头
export async function resolveWebDAVCredentials(db, env, metadata = {}, batch) {
  const channel = await loadConfiguredChannel(db, env, 'webdav', metadata, batch);
  if (channel) {
    return {
      source: 'config',
      baseUrl: channel.baseUrl || '',
      username: channel.username || '',
      password: channel.password || '',
      headers: normalizeWebDAVHeaders(channel.headers || {}),
      createDirectory: channel.createDirectory !== false,
      publicUrl: channel.publicUrl || '',
      filePath: metadata.WebDAVFilePath,
    };
  }

  return missingCredentials({
    baseUrl: '',
    username: '',
    password: '',
    headers: {},
    createDirectory: true,
    publicUrl: '',
    filePath: metadata.WebDAVFilePath,
  });
}

/* ========== 关键函数 ========== */

// 统一加载上传配置并定位 metadata 对应渠道
async function loadConfiguredChannel(db, env, groupName, metadata = {}, batch = {}) {
  // 同一批文件共享一次配置读取，各自按渠道名称和历史信息匹配凭据。
  batch.uploadConfig ??= loadChannelConfig(db, env, `${groupName} credentials`, batch.strict);
  const uploadConfig = await batch.uploadConfig;
  return findConfiguredChannel(uploadConfig, groupName, metadata);
}

/* ========== 工具函数 ========== */

// 返回稳定结构，调用方可根据 source 判断是否找到了可用配置
function missingCredentials(fields) {
  return {
    source: 'missing',
    ...fields,
  };
}
