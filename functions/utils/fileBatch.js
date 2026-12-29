import { runtimeCapabilities } from '../../deploy/common/runtime.js';
import { fileDatabaseOperation } from './database/errors.js';
import { isFileId } from './fileId.js';

// D1 免费版一次调用最多执行 50 次查询。移动还需要检查目标和写入新记录。
function batchSize(db, env, operation) {
    const { inlineBatchSize } = runtimeCapabilities(env);
    if (inlineBatchSize) return inlineBatchSize;
    if (operation === 'move') return 6;
    return db.deleteBatchSize;
}

export async function resolveBatch(db, env, operation, payload) {
    const size = batchSize(db, env, operation);
    if (payload?.folder === undefined) {
        const fileIds = normalizeBatchFileIds(payload?.fileIds, 500, payload?.paged);
        if (!fileIds.length) throw new Error('fileIds is required');
        return { fileIds: fileIds.slice(0, size), hasMore: fileIds.length > size };
    }

    if (typeof payload.folder !== 'string' || payload.fileIds !== undefined) {
        throw new Error('Provide either a folder or fileIds');
    }
    const folder = payload.folder.replace(/\/+$/, '');
    if (!isFileId(folder)) throw new Error('Invalid folder');
    const prefix = folder + '/';
    const cursor = payload.cursor || undefined;
    const page = await fileDatabaseOperation('DATABASE_READ', () => db.list({ prefix, cursor, limit: size }));
    const nextCursor = page.cursor || null;
    if ((page.list_complete === false && !nextCursor) || (nextCursor && nextCursor === cursor)) {
        throw new Error('Incomplete folder listing');
    }
    const fileIds = page.keys.map(item => item.name);
    if (fileIds.some(id => !id.startsWith(prefix))) throw new Error('Invalid folder listing');
    return { folder, fileIds, nextCursor, hasMore: !!nextCursor };
}

function normalizeBatchFileIds(values, maxBatchSize, exact = false) {
    if (!Array.isArray(values)) return [];
    const normalized = [];
    const seen = new Set();

    for (const value of values) {
        if (typeof value !== 'string') {
            throw new Error('fileIds must be an array of strings');
        }

        const fileId = exact ? value : value.trim().replace(/^\/+|\/+$/g, '');
        if (fileId && !seen.has(fileId)) {
            seen.add(fileId);
            normalized.push(fileId);
        }
    }

    if (normalized.length > maxBatchSize) {
        throw new Error(`A maximum of ${maxBatchSize} files can be processed at once`);
    }
    return normalized;
}

// 管理端自行翻页。原有一次性接口在当前请求中汇总结果，云端续批时使用独立的调用额度。
export async function runBatch(context, operation, payload, processPage) {
    if (payload?.paged) return processPage(context, payload);
    const request = { ...payload, paged: true };
    if (request.fileIds !== undefined) request.fileIds = normalizeBatchFileIds(request.fileIds, 500);
    // 首批存储请求和后续翻页共享外部请求额度，给缓存清理等操作预留 5 次。
    const { fileRequestBudget, inlineBatchSize } = runtimeCapabilities(context.env);
    const budget = { remaining: fileRequestBudget };
    const result = await processPage(context, request, budget);
    if (!result.hasMore) return result;

    const route = operation === 'move' ? '/api/manage/batch/move' : '/api/manage/delete/batch';
    const url = new URL(route, context.request.url);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    for (const key of ['Authorization', 'Cookie']) {
        if (context.request.headers.has(key)) headers.set(key, context.request.headers.get(key));
    }
    while (result.hasMore && !result.indexPending && budget.remaining > 0) {
        const page = { ...request, cursor: result.nextCursor };
        if (request.fileIds) page.fileIds = request.fileIds.slice(result.details.length);
        try {
            let next;
            if (inlineBatchSize) {
                next = await processPage(context, page);
            } else {
                budget.remaining--;
                const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(page), redirect: 'manual' });
                if (!response.ok) throw new Error('Batch request failed: ' + response.status);
                next = await response.json();
            }
            if (!Array.isArray(next.details) || !Array.isArray(next.failed)
                || (request.folder && next.hasMore && (!next.nextCursor || next.nextCursor === page.cursor))
                || (request.fileIds && !next.details.length)) {
                throw new Error('Incomplete batch response');
            }
            for (const field of ['details', 'failed', 'deleted', 'missing', 'processed']) {
                if (next[field]) result[field].push(...next[field]);
            }
            result.nextCursor = next.nextCursor;
            result.hasMore = next.hasMore;
            result.indexPending = next.indexPending;
            if (next.cleanupPending) result.cleanupPending = true;
        } catch (error) {
            console.error('Batch interrupted:', error);
            result.error = 'Batch interrupted';
            break;
        }
    }
    result.success = !result.hasMore && !result.failed.length && !result.indexPending && !result.cleanupPending;
    return result;
}

export async function mapConcurrent(values, concurrency, operation) {
    const results = new Array(values.length);
    if (values.length === 0) return results;

    const workerCount = Math.min(
        Math.max(1, Math.floor(Number(concurrency) || 1)),
        values.length
    );
    let nextIndex = 0;
    const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < values.length) {
            const index = nextIndex++;
            results[index] = await operation(values[index]);
        }
    });
    await Promise.all(workers);
    return results;
}
