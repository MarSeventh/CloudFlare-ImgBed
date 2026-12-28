import { getUploadConfig } from '../api/manage/sysConfig/upload.js';
import { getSecurityConfig } from '../api/manage/sysConfig/security.js';
import { getPageConfig } from '../api/manage/sysConfig/page.js';
import { getOthersConfig } from '../api/manage/sysConfig/others.js';
import { getDatabase } from './databaseAdapter.js';
import { getIndexMeta } from './indexManager.js';

const quotaTypes = { cfr2: 'CloudflareR2', s3: 'S3', huggingface: 'HuggingFace', webdav: 'WebDAV' };

async function filterChannelsByQuota(context, settings) {
    const limited = (type, channel) => (type !== 'huggingface' || channel.storageType === 'bucket')
        && channel.quota?.enabled && channel.quota.limitGB;
    const types = Object.keys(quotaTypes).filter(type => settings[type].channels.some(channel => limited(type, channel)));
    if (!types.length) return;

    // 多种渠道共用同一次容量查询。统计暂不可用时，保留已启用的上传渠道。
    const channels = types.map(type => quotaTypes[type]);
    const { success, channelStats } = await getIndexMeta(context, { channels });
    if (!success || !channelStats) return;
    for (const type of types) {
        settings[type].channels = settings[type].channels.filter(channel => {
            if (!limited(type, channel)) return true;
            const key = `${quotaTypes[type]}:${channel.name}`;
            // 旧 KV 索引仅按渠道名统计。
            const stats = channelStats[key] ?? channelStats[channel.name];
            const usedGB = (stats?.usedMB || 0) / 1024;
            return usedGB / channel.quota.limitGB * 100 < (channel.quota.threshold || 95);
        });
    }
}

export async function fetchUploadConfig(env, context = null, { throwOnError = false } = {}) {
    try {
        const db = getDatabase(env);
        const settings = await getUploadConfig(db, env);
        // 去除 已禁用 的渠道
        settings.telegram.channels = settings.telegram.channels.filter((channel) => channel.enabled);
        settings.cfr2.channels = settings.cfr2.channels.filter((channel) => channel.enabled);
        settings.s3.channels = settings.s3.channels.filter((channel) => channel.enabled);
        settings.discord.channels = settings.discord.channels.filter((channel) => channel.enabled);
        settings.huggingface.channels = settings.huggingface.channels.filter((channel) => channel.enabled);
        settings.webdav.channels = settings.webdav.channels.filter((channel) => channel.enabled);

        if (context) await filterChannelsByQuota(context, settings);

        return settings;
    } catch (error) {
        if (throwOnError) throw error;
        console.error('Failed to fetch upload config:', error);
        // 返回默认配置
        return {
            telegram: { channels: [] },
            cfr2: { channels: [] },
            s3: { channels: [] },
            discord: { channels: [] },
            huggingface: { channels: [] },
            webdav: { channels: [] }
        };
    }
}

export async function fetchSecurityConfig(env, options = {}) {
    try {
        const db = options.settings ?? getDatabase(env);
        const settings = await getSecurityConfig(db, env);
        return settings;
    } catch (error) {
        console.error('Failed to fetch security config:', error);
        if (options.throwOnError || env.STRICT_SECURITY_CONFIG === true) {
            throw error;
        }
        // 返回默认配置
        return {
            auth: {
                user: { authCode: "" },
                admin: { adminUsername: "", adminPassword: "" }
            },
            upload: {
                // 无法读取站点的隐私设置时，跳过本次 IP 记录。
                recordUploadIp: false,
                moderate: { enabled: false, channel: "default", moderateContentApiKey: "", nsfwApiPath: "" },
                ipQuery: {
                    enabled: false,
                    channel: "customApi",
                    customApi: { url: "", params: [{ key: "ip", value: "{ip}" }], responseFields: [] }
                }
            },
            access: {
                allowedDomains: "",
                whiteListMode: false,
                imageTransformEnabled: false,
                imageTransformAllowedSizes: "",
                sessionSecure: false,
                userSessionMaxAge: 14,
                adminSessionMaxAge: 14
            }
        };
    }
}

export async function fetchPageConfig(env) {
    try {
        const db = getDatabase(env);
        const settings = await getPageConfig(db, env);
        return settings;
    } catch (error) {
        console.error('Failed to fetch page config:', error);
        // 返回默认配置
        return { config: [] };
    }
}

export async function fetchOthersConfig(env) {
    try {
        const db = getDatabase(env);
        const settings = await getOthersConfig(db, env);
        return settings;
    } catch (error) {
        console.error('Failed to fetch others config:', error);
        // 返回默认配置
        return {
            telemetry: { enabled: false }
        };
    }
}
