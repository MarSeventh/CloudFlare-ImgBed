import {
    META_KEY, OPERATION_PREFIX, getIndexVersion, versionOf, chunkKeys, listRecords, readPage, readDirectorySummary,
    loadChunks, pendingOperationIds, readOperations, applyOperations, publish, newestFirst, mapLimited,
    MERGE_INTERVAL_MS, trackMergeUsage, pruneSnapshot, recentSnapshotFiles
} from './snapshot.js';
import { stagePage, collectPages } from './rebuild.js';

const INLINE_LIMIT = 20;
const REQUEST_BATCHES = 3;
// 同一实例里同时打开多个目录时，只启动一次后台合并。跨实例仍由发布时的版本检查处理。
const activeMerges = new WeakSet();

// 同一个 KV 键每秒只能写一次。连续发布时从上次写入完成后开始计时。
async function waitForManifest(meta, lastWrite = meta.lastUpdated) {
    if (!meta.version) return;
    const delay = MERGE_INTERVAL_MS - (Date.now() - lastWrite);
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
}

export class KVFileIndex {
    #store;
    #waitUntil;

    constructor(store, waitUntil) {
        this.#store = store;
        this.#waitUntil = waitUntil;
    }

    async record(type, data) {
        const items = data.files || data.operations || [data];
        if (type !== 'remove' && type !== 'batch_remove') {
            for (const item of items) {
                if (item.metadata != null) continue;
                const record = await this.#store.getWithMetadata(item.newFileId || item.fileId);
                if (!record?.metadata) throw new Error('File metadata unavailable');
                item.metadata = record.metadata;
            }
        }
        const timestamp = Date.now();
        const operationId = timestamp + '_' + crypto.randomUUID();
        await this.#store.put(OPERATION_PREFIX + operationId, JSON.stringify({ type, timestamp, data }));
        return operationId;
    }

    async recordBatch(type, data) {
        try {
            await this.record(type, data);
            return true;
        } catch (error) {
            console.error('Failed to synchronize file changes:', error);
            return false;
        }
    }

    async rebuild(progressCallback) {
        const db = this.#store;
        const startedAt = Date.now();
        const baseVersion = await getIndexVersion(db);
        const files = await listRecords(db, '', progressCallback);
        return this.publish(files, { startedAt, baseVersion });
    }

    stagePage(sessionId, chunkId, cursor) {
        return stagePage(this.#store, sessionId, chunkId, cursor);
    }

    async finalize(sessionId, totalChunks, totalFiles) {
        const page = await collectPages(this.#store, sessionId, totalChunks, totalFiles);
        if (page.error) return page;
        return this.publish(page.files, page.snapshot);
    }

    async publish(files, { startedAt, baseVersion, includeFiles = false }, db = this.#store) {
        const meta = baseVersion === 'corrupt' ? null : JSON.parse(await db.get(META_KEY));
        if (meta && versionOf(meta) !== baseVersion) {
            return { success: false, conflict: true, error: 'Index changed during rebuild' };
        }
        // 文件可能在扫描它所在的页后又被移动或删除。发布前补齐变更，容量和总数也使用同一份结果。
        const { ids, more } = await pendingOperationIds(db, meta, startedAt);
        const recent = !more && await recentSnapshotFiles(db, meta, startedAt);
        if (!recent) return { success: false, conflict: true, error: 'Too many changes during rebuild' };
        if (recent.changes) {
            files = files.filter(file => !recent.changes.has(file.id)).concat(recent.files);
        }

        const operations = await readOperations(db, ids);
        let lastOperationAt = meta?.lastOperationAt;
        if (operations.length) {
            const updated = await applyOperations(db, files, operations, meta || {});
            if (!updated) return { success: false, deferred: true };
            files = updated.files;
            lastOperationAt = updated.lastOperationAt;
        } else {
            files.sort(newestFirst);
        }
        const result = await publish(db, files, { meta, baseVersion, rebuiltAt: startedAt, operations, lastOperationAt });
        return includeFiles ? { ...result, files } : result;
    }

    #defer(work) {
        if (activeMerges.has(this.#store)) return;
        activeMerges.add(this.#store);
        // 让当前请求先发出剩余的配置读取，避免分块并发占满连接。
        const nextTurn = new Promise(resolve => setTimeout(resolve, 0));
        this.#waitUntil(nextTurn.then(work).catch(error => {
            console.warn('Background index merge deferred:', error);
        }).finally(() => activeMerges.delete(this.#store)));
    }

    // 首次上传后可由定时任务建立快照。空站点和没有变更的索引都无需扫描文件。
    async maintain({ budget, scheduled = false } = {}) {
        const db = trackMergeUsage(this.#store, budget);
        db.background = true;
        let meta = JSON.parse(await db.get(META_KEY));
        let pending = await pendingOperationIds(db, meta);
        if (!pending.ids.length) {
            if (meta) await pruneSnapshot(db, meta);
            return { processedOperations: 0 };
        }
        if (!meta) {
            const startedAt = Date.now();
            const files = await listRecords(db);
            const result = await this.publish(files, { startedAt, baseVersion: null }, db);
            if (!result.success) return { processedOperations: 0, more: true };
            // 重建前的操作按当前记录复核，避免把迟到的日志当成新写入。
            meta = result.metadata;
            pending = await pendingOperationIds(db, meta);
            if (!pending.ids.length) return { processedOperations: 0 };
        }
        return this.#mergeBatches(db, meta, pending, scheduled ? Infinity : REQUEST_BATCHES);
    }

    // 连续合并复用上一次发布的文件和分块。请求最多运行三批，定时任务按剩余额度继续。
    async #mergeBatches(db, meta, pending, maxBatches) {
        db.background = true;
        let processedOperations = 0;
        let snapshot;
        let lastWrite = meta.lastUpdated;
        for (let batch = 0; batch < maxBatches; batch++) {
            if (db.remaining < pending.ids.length + (snapshot ? 0 : meta.chunkCount) + 4) break;
            await waitForManifest(meta, lastWrite);
            if (snapshot && await getIndexVersion(db) !== meta.version) break;
            snapshot ??= await loadChunks(db, meta);
            const operations = await readOperations(db, pending.ids);
            const updated = await applyOperations(db, snapshot.files, operations, meta);
            if (!updated) break;
            const result = await publish(db, updated.files, {
                meta, baseVersion: versionOf(meta), chunks: snapshot.chunks, operations,
                lastOperationAt: updated.lastOperationAt, rebuiltAt: meta.rebuiltAt
            });
            if (!result.success) break;
            processedOperations += operations.length;
            if (!pending.more) return { processedOperations, more: false };
            if (batch + 1 >= maxBatches || db.remaining < 5) break;
            lastWrite = Date.now();
            meta = result.metadata;
            snapshot = { files: updated.files, chunks: result.chunks };
            pending = await pendingOperationIds(db, meta);
            if (!pending.ids.length) return { processedOperations, more: false };
        }
        return { processedOperations, more: true };
    }

    // 只有管理页显式请求快速读取时才返回旧快照。其他查询遇到积压时仍从文件记录取最新数据。
    async merge({ query, directoriesOnly } = {}) {
        const db = trackMergeUsage(this.#store);
        let meta;
        try {
            meta = JSON.parse(await db.get(META_KEY));
            if (!meta) {
                const startedAt = Date.now();
                const files = await listRecords(db);
                const result = await this.publish(files, { startedAt, baseVersion: null, includeFiles: true });
                if (!result.success) return result;
                return { success: true, index: { ...result.metadata, files: result.files }, processedOperations: 0 };
            }
            const pending = await pendingOperationIds(db, meta);
            const { ids, more } = pending;
            if (this.#waitUntil && query?.fast && ids.length > INLINE_LIMIT && meta.totalCount > 0) {
                // 同步期间客户端只检查进度，无需重复下载旧列表。
                const page = query.fast === 'sync' ? {} : await readPage(db, meta, query);
                this.#defer(() => this.#mergeBatches(db, meta, pending, REQUEST_BATCHES));
                return { success: true, page: { ...page, success: true, indexSyncing: true } };
            }
            if (more && this.#waitUntil) {
                this.#defer(() => this.#mergeBatches(db, meta, pending, REQUEST_BATCHES));
                return { success: false, more: true, processedOperations: 0 };
            }
            const operations = await readOperations(db, ids);
            if (!operations.length && directoriesOnly) {
                const summary = readDirectorySummary(meta);
                if (summary) {
                    const directories = new Set();
                    for (const entries of summary) {
                        for (const [dir] of entries) directories.add(dir);
                    }
                    return { success: true, directories: [...directories], processedOperations: 0 };
                }
            }
            if (!operations.length && query) {
                const page = await readPage(db, meta, query);
                return { success: true, page, processedOperations: 0 };
            }
            const snapshot = await loadChunks(db, meta);
            if (!operations.length) {
                return { success: true, index: { ...meta, files: snapshot.files }, processedOperations: 0 };
            }
            const { files, lastOperationAt } = await applyOperations(db, snapshot.files, operations, meta);
            const now = Date.now();
            const index = { files, totalCount: files.length, lastUpdated: now };
            const save = () => publish(db, files, {
                meta, baseVersion: versionOf(meta), chunks: snapshot.chunks,
                operations, lastOperationAt, rebuiltAt: meta.rebuiltAt
            });
            if (query?.fast && this.#waitUntil) {
                // 小批量变更已反映在本次结果中，发布快照不阻塞列表。
                this.#defer(async () => {
                    db.background = true;
                    await waitForManifest(meta);
                    await save();
                });
            } else if (!meta.version || now - meta.lastUpdated >= MERGE_INTERVAL_MS) {
                try {
                    const result = await save();
                    if (!result.success) return result;
                } catch (error) {
                    console.warn('Index publication deferred:', error);
                    return { success: !more, more, index: more ? null : index, deferred: true, processedOperations: 0 };
                }
            }
            return { success: !more, more, index: more ? null : index, processedOperations: operations.length };
        } catch (error) {
            console.error('Failed to read or merge index:', error);
            return { success: false, metadata: meta, error: error.message };
        }
    }

    async clearOperations() {
        const db = this.#store;
        const { keys, list_complete } = await db.list({ prefix: OPERATION_PREFIX, limit: 500 });
        await mapLimited(keys, ({ name }) => db.delete(name));
        return { success: true, deletedCount: keys.length, more: !list_complete };
    }

    async storageStats() {
        const db = this.#store;

        try {
            const metadataStr = await db.get(META_KEY);
            if (!metadataStr) {
                return {
                    success: false,
                    error: 'No chunked index metadata found',
                    isChunked: false
                };
            }

            const metadata = JSON.parse(metadataStr);

            const chunks = chunkKeys(metadata).map((key, chunkId) => ({ key, chunkId }));
            const chunkResults = await mapLimited(chunks, async ({ key, chunkId }) => {
                const data = await db.get(key);
                return { chunkId, exists: !!data, size: data?.length || 0 };
            });

            return {
                success: true,
                isChunked: true,
                metadata,
                chunks: chunkResults,
                totalChunks: metadata.chunkCount,
                existingChunks: chunkResults.filter(c => c.exists).length,
                totalSize: chunkResults.reduce((sum, c) => sum + c.size, 0)
            };

        } catch (error) {
            console.error('Error getting index storage stats:', error);
            return {
                success: false,
                error: error.message,
                isChunked: false
            };
        }
    }
}
