import { getDatabase } from './databaseAdapter.js';
import { fetchOthersConfig, fetchUploadConfig } from './sysConfig.js';
import { batchRemoveFilesFromIndex } from './indexManager.js';
import { countStorageDeleteRequests, deleteStoredFile } from '../api/manage/delete/[[path]].js';
import {
    FIXED_SUBREQUESTS, getSubrequestBudget, resolveExpiresAt
} from './fileExpiryHelpers.js';

// 到期后至少等这么久才删除；期间访问已返回 404
export const CLEANUP_GRACE_MS = 5 * 60 * 1000;
// 删除失败的文件推迟这么久再重试
export const CLEANUP_RETRY_MS = 60 * 60 * 1000;
// 管理端请求顺带清理的最小间隔
const OPPORTUNISTIC_INTERVAL_MS = 10 * 60 * 1000;

let lastOpportunisticRun = 0;

/**
 * 计算本次上传的到期时间
 * @returns {Promise<{expiresAt: number|null}|{error: string}>}
 */
export async function resolveUploadExpiry(context) {
    const { env, request, url } = context;
    const { fileExpiry } = await fetchUploadConfig(env);
    if (!fileExpiry?.enabled) {
        return { expiresAt: null };
    }

    // WebDAV 客户端经内部 Token 转发上传，同步工具遇到文件自行消失会出问题，不设置有效期
    const othersConfig = await fetchOthersConfig(env);
    if (isWebDAVInternalRequest(request, othersConfig.webDAV)) {
        return { expiresAt: null };
    }

    return resolveExpiresAt(fileExpiry, url.searchParams.get('expire'));
}

function isWebDAVInternalRequest(request, webDAVConfig) {
    const internalToken = webDAVConfig?.internalToken;
    const authHeader = request.headers.get('Authorization');
    if (!internalToken || !authHeader) {
        return false;
    }
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
    return token === internalToken;
}

async function deferRetry(expiry, target, now) {
    try {
        await expiry.defer(target, now + CLEANUP_RETRY_MS);
    } catch (error) {
        console.warn(`Failed to defer cleanup of ${target.fileId}:`, error);
    }
}

/**
 * 按请求预算清理已过宽限期的文件。逐个处理删除失败的文件，避免阻塞同批其他文件。
 * @returns {Promise<{deleted: number, failed: number, hasMore: boolean}>}
 */
export async function cleanupExpiredFiles(context, { now = Date.now(), limit } = {}) {
    const { env } = context;
    const { expiry } = getDatabase(env);
    const perFile = expiry.requestsPerFile;
    const budget = getSubrequestBudget(env) - FIXED_SUBREQUESTS;
    const batchSize = limit ?? Math.max(1, Math.floor(budget / perFile));
    const cutoff = now - CLEANUP_GRACE_MS;
    const due = await expiry.list(cutoff, batchSize);
    let hasMore = due.length >= batchSize;
    const capacity = env.SERVER_RUNTIME === 'node' ? Infinity : Math.max(perFile, budget);
    let remaining = capacity;

    let failed = 0;
    const targetsById = new Map();
    for (const item of due) {
        if (remaining < perFile) {
            hasMore = true;
            break;
        }
        remaining -= perFile;
        try {
            const target = await expiry.confirm(item, cutoff, targetsById.get(item.fileId));
            if (target) {
                target.extraRequests = target.record ? countStorageDeleteRequests(target.record) - 1 : 0;
                if (target.extraRequests > remaining) {
                    if (perFile + target.extraRequests <= capacity) {
                        // 本批剩余额度不足，下次从这个文件开始清理。
                        hasMore = true;
                        break;
                    }
                    await deferRetry(expiry, target, now);
                    failed++;
                    continue;
                }
                remaining -= target.extraRequests;
                targetsById.set(target.fileId, target);
            }
        } catch (error) {
            console.error(`Expired file check failed for ${item.fileId}:`, error);
            failed++;
        }
    }

    const targets = [...targetsById.values()];
    if (targets.length === 0) {
        return { deleted: 0, failed, hasMore };
    }

    // 先移除索引：之后删除失败时文件已到期不可访问，下次清理会再次移除；
    // 反过来先删记录，索引移除失败后就没有可重试的线索
    const indexResult = await batchRemoveFilesFromIndex(context, targets.map(target => target.fileId));
    if (!indexResult.success) {
        return { deleted: 0, failed: failed + targets.length, hasMore };
    }

    let deleted = 0;
    for (const target of targets) {
        const requestBudget = Number.isFinite(remaining) ? { remaining: remaining + target.extraRequests } : undefined;
        try {
            if (target.record) {
                const storageDeleted = await deleteStoredFile(env, target.fileId, target.record, { requestBudget });
                if (requestBudget) remaining = requestBudget.remaining;
                if (!storageDeleted) {
                    throw new Error('storage channel reported a failed deletion');
                }
                if (!await expiry.deleteIfUnchanged(target)) {
                    console.error(`Expired file ${target.fileId} was replaced during cleanup; its storage object was already deleted`);
                    failed++;
                    continue;
                }
                deleted++;
            }
        } catch (error) {
            console.error(`Expired file cleanup failed for ${target.fileId}:`, error);
            failed++;
            await deferRetry(expiry, target, now);
            continue;
        }

        await expiry.finish?.(target);
    }

    return { deleted, failed, hasMore };
}

/**
 * Pages 管理端请求顺带清理一批（Pages 没有定时任务，依靠它和手动清理）；Worker 和 Docker 使用各自的定时入口
 * 同一实例内限频，不额外写入状态；功能关闭时跳过，避免未使用该功能的 KV 部署消耗 list 额度
 */
export function maybeCleanupExpiredFiles(context, now = Date.now()) {
    if (context.env.SERVER_RUNTIME !== 'pages') {
        return;
    }
    if (now - lastOpportunisticRun < OPPORTUNISTIC_INTERVAL_MS) {
        return;
    }
    lastOpportunisticRun = now;
    context.waitUntil((async () => {
        const { fileExpiry } = await fetchUploadConfig(context.env);
        if (fileExpiry?.enabled) {
            await cleanupExpiredFiles(context, { now });
        }
    })().catch(error => {
        console.error('Expired files cleanup failed:', error);
    }));
}

// 清理任务和待清理数量共用相同的宽限期。
export async function countExpiredFiles(env, now = Date.now()) {
    return getDatabase(env).expiry.count(now - CLEANUP_GRACE_MS);
}
