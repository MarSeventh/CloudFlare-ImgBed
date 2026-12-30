import { deleteFailed, storageFailure, takeExtraRequest } from './deletion.js';

// How many times a rate-limited message delete is retried and the longest acceptable wait (seconds);
// chunked files delete several messages in a row
const DELETE_RATE_LIMIT_RETRIES = 2;
const MAX_DELETE_RETRY_AFTER_SECONDS = 5;

/**
 * Discord API 封装类
 * 用于上传文件到 Discord 频道并获取文件
 */
export class DiscordAPI {
    constructor(botToken, proxyUrl = '') {
        this.proxyOrigin = proxyUrl ? `https://${proxyUrl}` : '';
        this.baseURL = `${this.proxyOrigin || 'https://discord.com'}/api/v10`;
        this.defaultHeaders = {
            'Authorization': `Bot ${botToken}`,
            'User-Agent': 'DiscordBot (CloudFlare-ImgBed, 1.0)'
        };
    }

    // 附件保留 Discord 签名参数。只有 API 请求携带 Bot Token。
    attachmentURL(url) {
        const target = new URL(url);
        if (target.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(target.hostname)) {
            throw new Error('INVALID_ATTACHMENT_URL');
        }
        return this.proxyOrigin ? this.proxyOrigin + target.pathname + target.search : url;
    }

    /**
     * 发送文件到 Discord 频道
     * @param {File|Blob} file - 要发送的文件
     * @param {string} channelId - 频道 ID
     * @param {string} fileName - 文件名
     * @returns {Promise<Object>} API 响应结果
     */
    async sendFile(file, channelId, fileName = '') {
        const formData = new FormData();
        
        // Discord 使用 files[0] 作为文件字段名
        if (fileName) {
            formData.append('files[0]', file, fileName);
        } else {
            formData.append('files[0]', file);
        }

        const response = await fetch(`${this.baseURL}/channels/${channelId}/messages`, {
            method: 'POST',
            // Cloudflare Workers does not support the `error` redirect mode
            // unless the fetch_redirect_error compatibility flag is enabled.
            // Discord API calls must not follow redirects, so manual is the
            // compatible equivalent and still lets the caller reject 3xx.
            redirect: 'manual',
            headers: this.defaultHeaders,
            body: formData
        });

        console.log('Discord API response:', response.status, response.statusText);

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(`Discord API error: ${response.status} - ${errorData.message || response.statusText}`);
        }

        const responseData = await response.json();
        return responseData;
    }

    /**
     * 从响应中提取文件信息
     * @param {Object} responseData - Discord API 响应数据
     * @returns {Object|null} 文件信息对象或 null
     */
    getFileInfo(responseData) {
        try {
            if (!responseData || !responseData.id) {
                console.error('Invalid Discord response:', responseData);
                return null;
            }

            // Discord 消息中的附件在 attachments 数组中
            if (responseData.attachments && responseData.attachments.length > 0) {
                const attachment = responseData.attachments[0];
                return {
                    message_id: responseData.id,
                    attachment_id: attachment.id,
                    file_name: attachment.filename,
                    file_size: attachment.size,
                    content_type: attachment.content_type,
                    url: this.attachmentURL(attachment.url),
                    proxy_url: attachment.proxy_url
                };
            }

            return null;
        } catch (error) {
            console.error('Error parsing Discord response:', error.message);
            return null;
        }
    }

    /**
     * 获取消息信息（用于获取文件 URL）
     * @param {string} channelId - 频道 ID
     * @param {string} messageId - 消息 ID
     * @param {number} maxRetries - 最大重试次数（默认 3 次）
     * @returns {Promise<Object|null>} 消息数据或 null
     */
    async getMessage(channelId, messageId, maxRetries = 3, { signal } = {}) {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                signal?.throwIfAborted();
                const response = await fetch(`${this.baseURL}/channels/${channelId}/messages/${messageId}`, {
                    method: 'GET',
                    // Keep redirect handling compatible with Cloudflare
                    // Workers. A redirect response is rejected below.
                    redirect: 'manual',
                    headers: this.defaultHeaders,
                    signal
                });

                // 429 速率限制：等待后重试
                if (response.status === 429) {
                    const retryAfter = response.headers.get('Retry-After');
                    const waitTime = retryAfter ? parseFloat(retryAfter) * 1000 : 1000 * (attempt + 1);
                    console.warn(`Discord 429 rate limit, waiting ${waitTime}ms before retry ${attempt + 1}/${maxRetries}`);
                    
                    if (attempt < maxRetries) {
                        await new Promise(resolve => setTimeout(resolve, waitTime));
                        continue;
                    }
                }

                if (!response.ok) {
                    console.error('Discord getMessage error:', response.status, response.statusText);
                    return null;
                }

                const messageData = await response.json();
                return messageData;
            } catch (error) {
                if (signal) throw error;
                console.error('Error getting Discord message:', error.message);
                if (attempt < maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
                    continue;
                }
                return null;
            }
        }
        return null;
    }

    /**
     * 获取文件 URL
     * @param {string} channelId - 频道 ID
     * @param {string} messageId - 消息 ID
     * @returns {Promise<string|null>} 文件 URL 或 null
     */
    async getFileURL(channelId, messageId, { signal, maxRetries = 3 } = {}) {
        const message = await this.getMessage(channelId, messageId, maxRetries, { signal });
        
        if (message && message.attachments && message.attachments.length > 0) {
            return this.attachmentURL(message.attachments[0].url);
        }

        return null;
    }

    /**
     * 获取文件内容
     * @param {string} channelId - 频道 ID
     * @param {string} messageId - 消息 ID
     * @returns {Promise<Response>} 文件响应
     */
    async getFileContent(channelId, messageId) {
        const fileURL = await this.getFileURL(channelId, messageId);
        
        if (!fileURL) {
            throw new Error(`File URL not found for messageId: ${messageId}`);
        }

        const response = await fetch(fileURL);
        return response;
    }

    /**
     * 删除消息（用于删除文件）
     * @param {string} channelId - 频道 ID
     * @param {string} messageId - 消息 ID
     * @param {object} [options] - 当前文件的删除结果和批次请求额度
     * @returns {Promise<boolean>} 是否删除成功
     */
    async deleteMessage(channelId, messageId, options = {}) {
        try {
            let response;
            for (let attempt = 0; ; attempt++) {
                if (attempt > 0 && !takeExtraRequest(options)) return false;
                response = await fetch(`${this.baseURL}/channels/${channelId}/messages/${messageId}`, {
                    method: 'DELETE',
                    redirect: 'manual',
                    headers: this.defaultHeaders
                });
                // When rate-limited, wait Discord's retry_after (seconds) and retry; with no valid wait, too long a wait,
                // or no retries left, count as a failure
                if (response.status !== 429 || attempt >= DELETE_RATE_LIMIT_RETRIES) break;
                const limit = await response.clone().json().catch(() => null);
                // Accept only a numeric retry_after in the body or a non-empty numeric Retry-After header;
                // other values (booleans, strings etc.) aren't retried
                const bodyDelay = limit?.retry_after;
                const headerDelay = response.headers.get('Retry-After')?.trim();
                const retryAfter = bodyDelay !== undefined && bodyDelay !== null
                    ? (typeof bodyDelay === 'number' ? bodyDelay : NaN)
                    : (headerDelay ? Number(headerDelay) : NaN);
                if (!(retryAfter >= 0 && retryAfter <= MAX_DELETE_RETRY_AFTER_SECONDS)) break;
                await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
            }

            // Discord 删除成功返回 204 No Content
            if (response.status === 204) {
                return true;
            }

            // 只有 Unknown Message（10008）表示消息已不存在，删除的目的已经达到；
            // 频道不存在、无权访问等其他 404 仍按失败处理
            if (response.status === 404) {
                const error = await response.json().catch(() => null);
                if (error?.code === 10008) {
                    return true;
                }
                if (error?.code === 10003) return deleteFailed(options, 'STORAGE_CONFIG');
            }

            return deleteFailed(options, storageFailure(response.status));
        } catch {
            return deleteFailed(options, 'STORAGE_UNAVAILABLE');
        }
    }
}
