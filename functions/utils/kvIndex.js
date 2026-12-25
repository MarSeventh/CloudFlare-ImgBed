import { isFileRecord } from './fileId.js';
import { extractDirectory, queryIndexFiles } from './queryIndexFiles.js';
import { stripSensitiveMetadataInPlace } from './metadata/metadataSecurity.js';

export const META_KEY = 'manage@index@meta';
export const OPERATION_PREFIX = 'manage@index@operation_';
const CHUNK_SIZE = 5000;
const CHUNK_PREFIX = 'manage@index_';
const MERGE_LIMIT = 100;
// 给其他节点留出读取旧版本的时间。只回收已经发布且不再被引用的分块。
const RETENTION_MS = 120000;

export function versionOf(meta) {
    return meta?.version || meta?.lastUpdated || null;
}

export async function getIndexVersion(db) {
    const value = await db.get(META_KEY);
    try {
        return versionOf(JSON.parse(value));
    } catch {
        return 'corrupt';
    }
}

export function chunkKeys(meta) {
    return meta.keys ?? Array.from({ length: meta.chunkCount }, (_, i) => CHUNK_PREFIX + i);
}

export async function mapLimited(items, process) {
    const results = [];
    for (let i = 0; i < items.length; i += 6) {
        const batch = await Promise.allSettled(items.slice(i, i + 6).map(process));
        for (const item of batch) {
            if (item.status === 'rejected') throw item.reason;
            results.push(item.value);
        }
    }
    return results;
}

export async function loadChunks(db, meta) {
    if (!Number.isSafeInteger(meta.chunkCount) || meta.chunkCount < 0 || !Number.isSafeInteger(meta.totalCount)) {
        throw new Error('Invalid index manifest');
    }
    const keys = chunkKeys(meta);
    if (keys.length !== meta.chunkCount) {
        throw new Error('Invalid index manifest');
    }
    const files = [];
    const chunks = await mapLimited(keys, async key => {
        const chunk = JSON.parse(await db.get(key));
        if (!Array.isArray(chunk)) throw new Error('Missing index chunk');
        return chunk;
    });
    for (const chunk of chunks) files.push(...chunk);
    if (files.length !== meta.totalCount) throw new Error('Incomplete index chunks');
    return { files, chunks };
}

export async function listRecordPage(db, prefix, cursor) {
    const page = await db.list({ prefix, cursor: cursor || undefined, limit: 1000 });
    if ((page.list_complete === false && !page.cursor) || (page.cursor && page.cursor === cursor)) {
        throw new Error('Incomplete file listing');
    }
    const files = [];
    for (const { name, metadata } of page.keys) {
        if (isFileRecord(name, metadata)) {
            files.push({ id: name, metadata: stripSensitiveMetadataInPlace(metadata) });
        }
    }
    return { files, nextCursor: page.list_complete ? null : page.cursor || null };
}

export async function listRecords(db, prefix = '', onProgress) {
    const files = [];
    let cursor;
    do {
        const page = await listRecordPage(db, prefix, cursor);
        files.push(...page.files);
        onProgress?.(files.length);
        cursor = page.nextCursor;
    } while (cursor);
    return files;
}

function summarizeFiles(files) {
    const channelStats = Object.create(null);
    let totalSizeMB = 0;
    for (const { metadata } of files) {
        const { Channel, ChannelName, FileSize } = metadata;
        const size = parseFloat(FileSize) || 0;
        totalSizeMB += size;
        if (!Channel || !ChannelName) continue;
        const key = Channel + ':' + ChannelName;
        const stats = channelStats[key] ??= { usedMB: 0, fileCount: 0 };
        stats.usedMB += size;
        stats.fileCount++;
    }
    return { totalCount: files.length, totalSizeMB: Math.round(totalSizeMB * 100) / 100, channelStats };
}

// 每块以原有的末尾文件为边界。头部新增或中间删除文件时，后面的完整分块仍然可以复用。
function partition(files, chunks, keys) {
    const parts = [];
    let start = 0;
    function split(end) {
        while (start < end) {
            // 把余量留在最新的一块，连续上传时只需更新这一块。
            const length = (end - start) % CHUNK_SIZE || CHUNK_SIZE;
            parts.push({ files: files.slice(start, start + length) });
            start += length;
        }
    }
    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (!chunk.length) continue;
        if (chunk.every((file, j) => files[start + j] === file)) {
            parts.push({ key: keys[i], files: chunk });
            start += chunk.length;
            continue;
        }
        const last = chunk[chunk.length - 1];
        let end = start;
        while (end < files.length && files[end].metadata.TimeStamp >= last.metadata.TimeStamp) {
            if (files[end++] === last) break;
        }
        const offset = end - chunk.length;
        if (offset > start && chunk.length === CHUNK_SIZE && chunk.every((file, j) => files[offset + j] === file)) {
            split(offset);
            parts.push({ key: keys[i], files: chunk });
            start = end;
        } else {
            split(end);
        }
    }
    split(files.length);
    return parts;
}

// 目录过于分散时不保存目录摘要，避免清单随文件数线性增长。
function directorySummary(parts) {
    const summary = [];
    let entries = 0;
    for (const part of parts) {
        const counts = new Map();
        for (const { id, metadata } of part.files) {
            const dir = metadata.Directory || extractDirectory(id);
            if (dir && !dir.endsWith('/')) return;
            if (!counts.has(dir) && ++entries > 1000) return;
            counts.set(dir, (counts.get(dir) || 0) + 1);
        }
        summary.push([...counts]);
    }
    return summary;
}

// 未筛选的列表可通过目录摘要定位页码，只解析当前页涉及的分块。
export async function readPage(db, meta, options) {
    const { directory = '', count = 50, start = 0, countOnly, includeSubdirFiles } = options;
    if (options.search || ['channel', 'listType', 'accessStatus', 'label', 'fileType', 'channelName', 'includeTags', 'excludeTags']
        .some(key => options[key]?.length)) return;
    const indexLastUpdated = meta.lastUpdated;
    if (countOnly && !directory && Number.isSafeInteger(meta.totalCount)) {
        return { success: true, totalCount: meta.totalCount, indexLastUpdated };
    }
    if (!meta.directories || count === -1 && !countOnly) return;
    const prefix = directory && !directory.endsWith('/') ? directory + '/' : directory;
    const directories = new Set();
    const keys = [];
    let offset = Math.max(start, 0);
    let remaining = Math.max(count, 1);
    let totalCount = 0;
    let directFileCount = 0;
    let selectedCount = 0;
    for (const [i, entries] of meta.directories.entries()) {
        let matches = 0;
        for (const [dir, size] of entries) {
            if (!dir.startsWith(prefix)) continue;
            totalCount += size;
            if (dir === prefix) directFileCount += size;
            else directories.add(dir.slice(0, dir.indexOf('/', prefix.length)));
            if (includeSubdirFiles || dir === prefix) matches += size;
        }
        if (countOnly || !matches || remaining <= 0) continue;
        if (matches <= offset && !keys.length) {
            offset -= matches;
            continue;
        }
        keys.push(meta.keys[i]);
        selectedCount += entries.reduce((sum, [, size]) => sum + size, 0);
        remaining -= matches - (keys.length === 1 ? offset : 0);
    }
    if (countOnly) return { success: true, totalCount, indexLastUpdated };
    const { files } = await loadChunks(db, { keys, chunkCount: keys.length, totalCount: selectedCount });
    const page = queryIndexFiles(files, { ...options, start: offset }, { indexLastUpdated });
    return { ...page, totalCount, directFileCount, directories: [...directories], directFolderCount: directories.size };
}

export async function publish(db, files, { meta, baseVersion, chunks = [], operations = [], rebuiltAt, lastOperationAt }) {
    const version = Date.now() + '_' + crypto.randomUUID();
    const oldKeys = meta ? chunkKeys(meta) : [];
    const parts = partition(files, chunks, oldKeys);
    const keys = parts.map((part, i) => part.key || CHUNK_PREFIX + version + '_' + i);
    const now = Date.now();
    if (meta) await collectRetired(db, meta);
    const applied = { ...meta?.applied };
    for (const op of operations) applied[op.id] = now;
    const retired = { ...meta?.retired };
    // 失败的写入可能留下未发布的分块。完整重建时将它们一并纳入延迟回收。
    if (rebuiltAt && !operations.length) {
        const page = await db.list({ prefix: CHUNK_PREFIX, limit: 1000 });
        for (const { name } of page.keys) {
            if (/^manage@index_\d+_[a-f0-9-]+_\d+$/.test(name)) retired[name] ??= now;
        }
    }
    for (const key of oldKeys) {
        if (!keys.includes(key)) retired[key] = now;
    }
    const manifest = {
        ...summarizeFiles(files), version, lastUpdated: now, chunkSize: CHUNK_SIZE,
        keys, chunkCount: keys.length, directories: directorySummary(parts), retired, applied, rebuiltAt, lastOperationAt,
    };
    // 先写不可变分块，最后切换清单。发布失败时仍能读取上一次完整快照。
    const staged = [];
    try {
        const writes = parts.flatMap((part, i) => part.key ? [] : [{ key: keys[i], files: part.files }]);
        await mapLimited(writes, async ({ key, files }) => {
            await db.put(key, JSON.stringify(files));
            staged.push(key);
        });
        if (await getIndexVersion(db) !== baseVersion) {
            await mapLimited(staged, key => db.delete(key));
            return { success: false, conflict: true, error: 'Index changed during publication' };
        }
    } catch (error) {
        await mapLimited(staged, key => db.delete(key));
        throw error;
    }
    await db.put(META_KEY, JSON.stringify(manifest));
    return { success: true, metadata: manifest, indexedCount: files.length, lastUpdated: now };
}

// 只清理从已发布清单读到的记录，未成功发布的操作始终可重试。
async function collectRetired(db, meta) {
    const cutoff = Date.now() - RETENTION_MS;
    const expired = Object.keys(meta.retired || {}).filter(key =>
        key.startsWith(CHUNK_PREFIX) && meta.retired[key] < cutoff && !meta.keys.includes(key)
    ).slice(0, 40);
    const ids = Object.keys(meta.applied || {}).filter(id => meta.applied[id] < cutoff).slice(0, MERGE_LIMIT * 2);
    if (!expired.length && !ids.length) return;
    if (await getIndexVersion(db) !== versionOf(meta)) return;
    await mapLimited(expired, async key => {
        await db.delete(key);
        delete meta.retired[key];
    });
    await mapLimited(ids, async id => {
        await db.delete(OPERATION_PREFIX + id);
        delete meta.applied[id];
    });
}

export async function pendingOperations(db, meta) {
    const ids = [];
    let cursor;
    do {
        const page = await db.list({ prefix: OPERATION_PREFIX, limit: 1000, cursor });
        for (const { name } of page.keys) {
            const id = name.slice(OPERATION_PREFIX.length);
            if (!meta.applied?.[id]) ids.push(id);
            if (ids.length > MERGE_LIMIT) break;
        }
        if (page.list_complete === false && (!page.cursor || cursor === page.cursor)) {
            throw new Error('Incomplete operation listing');
        }
        cursor = page.cursor;
    } while (cursor && ids.length <= MERGE_LIMIT);
    const operations = await mapLimited(ids.slice(0, MERGE_LIMIT), async id => {
        const value = await db.get(OPERATION_PREFIX + id);
        if (!value) throw new Error('Pending operation unavailable');
        return { ...JSON.parse(value), id };
    });
    return { operations, more: ids.length > MERGE_LIMIT };
}

export function newestFirst(a, b) {
    return b.metadata.TimeStamp - a.metadata.TimeStamp;
}

// 一批操作只建立一次变更表，未变化的文件保留原对象，供分块复用。
export async function applyOperations(db, files, operations, meta) {
    const changes = new Map();
    const existing = operations.some(op => op.data.options?.skipExisting) && new Set(files.map(file => file.id));
    const previous = meta.lastOperationAt || Number(meta.lastOperationId?.split('_')[0]) || 0;
    operations.sort((a, b) => a.timestamp - b.timestamp);
    const changedAt = new Map();
    for (const { type, data, timestamp } of operations) {
        // 迟到的日志可能早于重建或同一文件的后续操作，以当前文件记录为准。
        const late = timestamp < meta.rebuiltAt || timestamp <= previous;
        function change(id, metadata) {
            const ambiguous = changedAt.get(id) === timestamp;
            changes.set(id, late || ambiguous ? undefined : metadata);
            changedAt.set(id, timestamp);
        }
        switch (type) {
            case 'add': change(data.fileId, data.metadata); break;
            case 'remove': change(data.fileId, null); break;
            case 'batch_add':
                for (const { fileId, metadata } of data.files) {
                    if (data.options?.skipExisting && (changes.has(fileId) ? changes.get(fileId) : existing.has(fileId))) continue;
                    change(fileId, metadata);
                }
                break;
            case 'batch_remove':
                for (const id of data.fileIds) change(id, null);
                break;
            case 'move':
            case 'batch_move':
                for (const item of type === 'move' ? [data] : data.operations) {
                    change(item.originalFileId, null);
                    change(item.newFileId, item.metadata);
                }
                break;
            default: throw new Error('Unknown index operation');
        }
    }
    const lateIds = [];
    for (const [id, metadata] of changes) {
        if (metadata === undefined) lateIds.push(id);
    }
    // 大批量移动可能涉及数千个键，改为分页列举，避免逐个读取耗尽请求额度。
    if (lateIds.length > 300) {
        let cursor;
        do {
            const page = await listRecordPage(db, '', cursor);
            for (const { id, metadata } of page.files) {
                if (changes.has(id) && changes.get(id) === undefined) changes.set(id, metadata);
            }
            cursor = page.nextCursor;
        } while (cursor);
    } else {
        await mapLimited(lateIds, async id => {
            const record = await db.getWithMetadata(id);
            changes.set(id, stripSensitiveMetadataInPlace(record?.metadata || null));
        });
    }
    const updated = files.filter(file => !changes.has(file.id));
    for (const [id, metadata] of changes) {
        if (metadata) updated.push({ id, metadata });
    }
    updated.sort(newestFirst);
    return { files: updated, lastOperationAt: Math.max(previous, operations.at(-1).timestamp) };
}
