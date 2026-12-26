import { getDatabase, checkDatabaseConfig } from './databaseAdapter.js';
import { stripSensitiveMetadata } from './metadata/metadataSecurity.js';
import { extractDirectory, queryIndexFiles } from './queryIndexFiles.js';
import { readNativeFiles } from './nativeFileQuery.js';
import { getNativeFileInfo, getNativeFileMeta, getNativeDirectories } from './nativeFileStats.js';
import {
    normalizeChannel, incrementStat, createUploadTrendAccumulator, addUploadTrendPoint, finalizeUploadTrend
} from './uploadTrend.js';
import {
    META_KEY, OPERATION_PREFIX, getIndexVersion, versionOf, chunkKeys, listRecords, readPage, readDirectorySummary,
    loadChunks, pendingOperations, applyOperations, publish, newestFirst, mapLimited,
    MERGE_INTERVAL_MS, trackMergeUsage, continueMerge
} from './kvIndex.js';

// D1 和 Docker 的文件表随写入即时更新。只有 KV 需要额外记录待合并的操作。
async function recordOperation(context, type, data, count) {
    const result = { success: true };
    if (count !== undefined) result.totalProcessed = count;
    if (checkDatabaseConfig(context.env).usingD1) return result;

    try {
        const db = getDatabase(context.env);
        const items = data.files || data.operations || [data];
        if (type !== 'remove' && type !== 'batch_remove') {
            for (const item of items) {
                if (item.metadata != null) continue;
                const record = await db.getWithMetadata(item.newFileId || item.fileId);
                if (!record?.metadata) throw new Error('File metadata unavailable');
                item.metadata = record.metadata;
            }
        }
        const timestamp = Date.now();
        const operationId = timestamp + '_' + crypto.randomUUID();
        await db.put(OPERATION_PREFIX + operationId, JSON.stringify({ type, timestamp, data }));
        return { ...result, operationId };
    } catch (error) {
        console.error('Failed to record index operation:', error);
        return { success: false, error: error.message, totalProcessed: 0 };
    }
}

export function addFileToIndex(context, fileId, metadata) {
    return recordOperation(context, 'add', { fileId, metadata });
}

export function batchAddFilesToIndex(context, files, { skipExisting = false } = {}) {
    return recordOperation(context, 'batch_add', {
        files: files.map(({ fileId, metadata }) => ({ fileId, metadata })),
        options: { skipExisting }
    }, files.length);
}

export function removeFileFromIndex(context, fileId) {
    return recordOperation(context, 'remove', { fileId });
}

export function batchRemoveFilesFromIndex(context, fileIds) {
    return recordOperation(context, 'batch_remove', { fileIds }, fileIds.length);
}

export function moveFileInIndex(context, originalFileId, newFileId, metadata) {
    return recordOperation(context, 'move', { originalFileId, newFileId, metadata });
}

export function batchMoveFilesInIndex(context, operations) {
    return recordOperation(context, 'batch_move', {
        operations: operations.map(({ originalFileId, newFileId, metadata }) => ({ originalFileId, newFileId, metadata }))
    }, operations.length);
}

export async function publishRebuiltIndex(context, files, { startedAt, baseVersion, includeFiles = false }) {
    const db = getDatabase(context.env);
    const meta = baseVersion === 'corrupt' ? null : JSON.parse(await db.get(META_KEY));
    if (meta && versionOf(meta) !== baseVersion) {
        return { success: false, conflict: true, error: 'Index changed during rebuild' };
    }
    // 文件可能在扫描它所在的页后又被移动或删除。发布前补齐变更，容量和总数也使用同一份结果。
    const { operations, more } = await pendingOperations(db, meta, startedAt);
    if (more) return { success: false, conflict: true, error: 'Too many changes during rebuild' };

    let lastOperationAt = meta?.lastOperationAt;
    if (operations.length) {
        const updated = await applyOperations(db, files, operations, meta || {});
        files = updated.files;
        lastOperationAt = updated.lastOperationAt;
    } else {
        files.sort(newestFirst);
    }
    const result = await publish(db, files, { meta, baseVersion, rebuiltAt: startedAt, operations, lastOperationAt });
    return includeFiles ? { ...result, files } : result;
}

export async function rebuildIndex(context, progressCallback) {
    try {
        if (checkDatabaseConfig(context.env).usingD1) {
            const metadata = await getNativeFileMeta(context);
            return { success: true, metadata, indexedCount: metadata.totalCount, lastUpdated: metadata.lastUpdated };
        }
        const db = getDatabase(context.env);
        const startedAt = Date.now();
        const baseVersion = await getIndexVersion(db);
        const files = await listRecords(db, '', progressCallback);
        return await publishRebuiltIndex(context, files, { startedAt, baseVersion });
    } catch (error) {
        console.error('Failed to rebuild index:', error);
        return { success: false, error: error.message };
    }
}

// 前台只合并一批。仍有积压时直接查询文件记录，后续合并不阻塞响应。
export async function mergeOperationsToIndex(context, { query, directoriesOnly } = {}) {
    if (checkDatabaseConfig(context.env).usingD1) return { success: true, processedOperations: 0 };
    const db = trackMergeUsage(getDatabase(context.env));
    let meta;
    try {
        meta = JSON.parse(await db.get(META_KEY));
        if (!meta) {
            const startedAt = Date.now();
            const files = await listRecords(db);
            const result = await publishRebuiltIndex(context, files, { startedAt, baseVersion: null, includeFiles: true });
            if (!result.success) return result;
            return { success: true, index: { ...result.metadata, files: result.files }, processedOperations: 0 };
        }
        const { operations, more } = await pendingOperations(db, meta);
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
        // 同一 KV 键每秒只能写一次，期间直接使用内存中的合并结果。
        if (!meta.version || now - meta.lastUpdated >= MERGE_INTERVAL_MS) {
            try {
                const result = await publish(db, files, {
                    meta, baseVersion: versionOf(meta), chunks: snapshot.chunks,
                    operations, lastOperationAt, rebuiltAt: meta.rebuiltAt
                });
                if (!result.success) return result;
                if (more && context.waitUntil) {
                    context.waitUntil(continueMerge(db, files, result).catch(error => {
                        console.warn('Background index merge deferred:', error);
                    }));
                }
            } catch (error) {
                // 本次查询仍可使用合并结果，未发布的日志会在下次读取时重试。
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

export async function readIndex(context, options = {}) {
    try {
        if (checkDatabaseConfig(context.env).usingD1) return await readNativeFiles(context, options);
        const result = await mergeOperationsToIndex(context, { query: options });
        if (result.page) return result.page;
        if (result.success) {
            const { files, lastUpdated } = result.index;
            return queryIndexFiles(files, options, { indexLastUpdated: lastUpdated });
        }
        if (!options.fallbackToDatabase && !result.more) throw new Error(result.error);
        const directory = options.directory || '';
        const prefix = directory && !directory.endsWith('/') ? directory + '/' : directory;
        const files = await listRecords(getDatabase(context.env), prefix);
        return queryIndexFiles(files, options, { indexed: false });
    } catch (error) {
        console.error('Error reading file list:', error);
        return { success: false, error: error.message, files: [], directories: [], returnedCount: 0 };
    }
}

export async function getIndexInfo(context, options = {}) {
    try {
        if (checkDatabaseConfig(context.env).usingD1) return await getNativeFileInfo(context, options);
        const result = await mergeOperationsToIndex(context);
        let index = result.index;
        if (result.more) {
            const files = await listRecords(getDatabase(context.env));
            files.sort(newestFirst);
            index = { files, totalCount: files.length, lastUpdated: Date.now() };
        } else if (!result.success) {
            const { totalCount, lastUpdated } = result.metadata || {};
            if (Number.isSafeInteger(totalCount) && totalCount > 0) {
                return { success: true, partial: true, totalFiles: totalCount, lastUpdated };
            }
            return { success: false, error: 'Index unavailable' };
        }
        const publicRecord = file => file && { id: file.id, metadata: stripSensitiveMetadata(file.metadata) };
        // 统计各渠道文件数量
        const channelStats = Object.create(null);
        const directoryStats = Object.create(null);
        const typeStats = Object.create(null);
        const uploadTrend = createUploadTrendAccumulator(index.files, options);

        index.files.forEach(file => {
            const metadata = file.metadata || {};

            // 渠道统计
            const channel = normalizeChannel(metadata.Channel);
            incrementStat(channelStats, channel);

            // 目录统计
            const dir = metadata.Directory || extractDirectory(file.id) || '/';
            incrementStat(directoryStats, dir);

            // 类型统计
            let listType = metadata.ListType || 'None';
            const label = metadata.Label || 'None';
            if (listType !== 'White' && label === 'adult') {
                listType = 'Block';
            }
            incrementStat(typeStats, listType);

            addUploadTrendPoint(uploadTrend, metadata, channel);
        });

        return {
            success: true,
            totalFiles: index.totalCount,
            lastUpdated: index.lastUpdated,
            channelStats,
            directoryStats,
            typeStats,
            uploadTrend: finalizeUploadTrend(uploadTrend),
            oldestFile: publicRecord(index.files.at(-1)),
            newestFile: publicRecord(index.files[0])
        };
    } catch (error) {
        console.error('Error getting index info:', error);
        return { success: false, error: 'Index unavailable' };
    }
}

export async function getIndexMeta(context, { refresh = false, channels } = {}) {
    try {
        if (checkDatabaseConfig(context.env).usingD1) return await getNativeFileMeta(context, channels);
        if (refresh) {
            const result = await rebuildIndex(context);
            return result.success ? { success: true, ...result.metadata } : result;
        }
        const meta = JSON.parse(await getDatabase(context.env).get(META_KEY));
        if (!meta) return { success: false, error: 'Index unavailable' };
        const { totalCount, totalSizeMB, channelStats, lastUpdated } = meta;
        return { success: true, totalCount, totalSizeMB, channelStats, lastUpdated };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

export async function deleteAllOperations(context) {
    if (checkDatabaseConfig(context.env).usingD1) return { success: true, deletedCount: 0 };
    const db = getDatabase(context.env);
    const { keys, list_complete } = await db.list({ prefix: OPERATION_PREFIX, limit: 500 });
    await mapLimited(keys, ({ name }) => db.delete(name));
    return { success: true, deletedCount: keys.length, more: !list_complete };
}

export async function getIndexStorageStats(context) {
    if (checkDatabaseConfig(context.env).usingD1) return { success: true, isChunked: false };
    const { env } = context;
    const db = getDatabase(env);

    try {
        // 获取元数据
        const metadataStr = await db.get(META_KEY);
        if (!metadataStr) {
            return {
                success: false,
                error: 'No chunked index metadata found',
                isChunked: false
            };
        }

        const metadata = JSON.parse(metadataStr);

        // 检查各个分块的存在情况
        const chunks = chunkKeys(metadata).map((key, chunkId) => ({ key, chunkId }));
        const chunkResults = await mapLimited(chunks, async ({ key, chunkId }) => {
            const data = await db.get(key);
            return { chunkId, exists: !!data, size: data?.length || 0 };
        });

        const stats = {
            success: true,
            isChunked: true,
            metadata,
            chunks: chunkResults,
            totalChunks: metadata.chunkCount,
            existingChunks: chunkResults.filter(c => c.exists).length,
            totalSize: chunkResults.reduce((sum, c) => sum + c.size, 0)
        };

        return stats;

    } catch (error) {
        console.error('Error getting index storage stats:', error);
        return {
            success: false,
            error: error.message,
            isChunked: false
        };
    }
}

export async function getDirectoryTree(context) {
    if (checkDatabaseConfig(context.env).usingD1) return buildTree(await getNativeDirectories(context));
    const result = await mergeOperationsToIndex(context, { directoriesOnly: true });
    if (result.directories) return buildTree(result.directories);
    if (!result.success && !result.more) throw new Error(result.error);
    const files = result.more ? await listRecords(getDatabase(context.env)) : result.index.files;
    const directories = new Set(files.map(file => file.metadata.Directory || extractDirectory(file.id)));
    return buildTree([...directories]);
}

function buildTree(directories) {
    // 创建根节点
    const root = {
        name: "/",
        path: "",
        children: []
    };

    // 如果没有目录，返回仅包含根节点的空树
    if (!directories || directories.length === 0) {
        return root;
    }

    // 使用 Map 存储已创建的节点，key 为路径
    const nodeMap = new Map();
    nodeMap.set("", root);

    // 对目录进行排序，确保父目录在子目录之前处理
    const sortedDirs = [...directories].sort();

    for (const dirPath of sortedDirs) {
        // 跳过空路径（根目录已创建）
        if (!dirPath) continue;

        // 规范化路径：确保以 / 结尾
        const normalizedPath = dirPath.endsWith('/') ? dirPath : dirPath + '/';

        // 如果节点已存在，跳过
        if (nodeMap.has(normalizedPath)) continue;

        // 分割路径获取各级目录名
        const parts = normalizedPath.split('/').filter(part => part !== '');

        // 逐级创建节点
        let currentPath = "";
        let parentNode = root;

        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            currentPath = currentPath + part + '/';

            // 检查当前路径的节点是否已存在
            if (nodeMap.has(currentPath)) {
                parentNode = nodeMap.get(currentPath);
            } else {
                // 创建新节点
                const newNode = {
                    name: part,
                    path: currentPath,
                    children: []
                };

                // 添加到父节点的 children 中
                parentNode.children.push(newNode);

                // 存储到 Map 中
                nodeMap.set(currentPath, newNode);

                // 更新父节点引用
                parentNode = newNode;
            }
        }
    }

    // 对每个节点的 children 按名称排序
    const sortChildren = (node) => {
        node.children.sort((a, b) => a.name.localeCompare(b.name));
        node.children.forEach(sortChildren);
    };
    sortChildren(root);

    return root;
}
