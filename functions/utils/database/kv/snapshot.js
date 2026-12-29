import { isFileRecord } from '../../fileId.js';
import { extractDirectory, createIndexQuery } from '../queryIndexFiles.js';
import { stripSensitiveMetadataInPlace } from '../../metadata/metadataSecurity.js';

export const META_KEY = 'manage@index@meta';
export const OPERATION_PREFIX = 'manage@index@operation_';
const CHUNK_SIZE = 5000;
const CHUNK_PREFIX = 'manage@index_';
const MERGE_LIMIT = 100;
export const MERGE_INTERVAL_MS = 1000;
// 前后台共用一次请求的 1000 次内部服务调用，给文件列表回退、鉴权和到期清理留出余量。
const MERGE_BUDGET = 800;
// 给其他节点留出读取旧版本的时间。只回收已经发布且不再被引用的分块。
const RETENTION_MS = 120000;

// 迟到的日志需要额外核对文件，旧分块也可能需要回收，不能只按日志条数估算开销。
export function trackMergeUsage(db, budget = MERGE_BUDGET) {
    const tracked = { remaining: Math.min(budget, MERGE_BUDGET), background: false };
    for (const method of ['get', 'getWithMetadata', 'list', 'put', 'delete']) {
        tracked[method] = async (...args) => {
            if (tracked.background && tracked.remaining <= 0) throw new Error('Background merge budget exhausted');
            tracked.remaining--;
            return db[method](...args);
        };
    }
    return tracked;
}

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
    if (!Number.isSafeInteger(meta.chunkCount) || meta.chunkCount < 0 || !Number.isSafeInteger(meta.totalCount) ||
        meta.totalCount < 0 || (meta.keys && meta.keys.length !== meta.chunkCount)) {
        throw new Error('Invalid index manifest');
    }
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

async function readChunk(db, key) {
    const chunk = JSON.parse(await db.get(key));
    if (!Array.isArray(chunk)) throw new Error('Missing index chunk');
    return chunk;
}

export async function loadChunks(db, meta) {
    const keys = chunkKeys(meta);
    const files = [];
    const chunks = await mapLimited(keys, key => readChunk(db, key));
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

function addUsage(stats, files, skip) {
    for (const { id, metadata } of files) {
        if (skip?.has(id)) continue;
        stats.totalCount++;
        const { Channel, ChannelName, FileSize, FileSizeBytes } = metadata;
        const size = FileSizeBytes == null ? parseFloat(FileSize) || 0 : FileSizeBytes / 1048576;
        stats.totalSizeMB += size;
        if (!Channel || !ChannelName) continue;
        const key = Channel + ':' + ChannelName;
        const channel = stats.channelStats[key] ??= { usedMB: 0, fileCount: 0 };
        channel.usedMB += size;
        channel.fileCount++;
    }
}

function summarizeFiles(files) {
    const stats = { totalCount: 0, totalSizeMB: 0, channelStats: Object.create(null) };
    addUsage(stats, files);
    return stats;
}

// 手动刷新用量只逐页累计文件大小，不排序、构建或覆盖索引。
export async function readUsage(db, meta) {
    const recent = await recentSnapshotFiles(db, meta, Date.now());
    // 近期变更超过核对预算时仍可直接统计原始记录，结果不会用于发布索引。
    const stats = summarizeFiles(recent?.files ?? []);
    let cursor;
    do {
        const page = await listRecordPage(db, '', cursor);
        addUsage(stats, page.files, recent?.changes);
        cursor = page.nextCursor;
    } while (cursor);
    stats.totalSizeMB = Math.round(stats.totalSizeMB * 100) / 100;
    return { ...stats, lastUpdated: Date.now() };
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

// 目录摘要只用于加速。旧索引没有摘要，或摘要不完整时，仍可直接读取文件分块。
export function readDirectorySummary(meta) {
    if (meta.directories?.length !== meta.chunkCount) return;
    let total = 0;
    for (const entries of meta.directories) {
        if (!Array.isArray(entries)) return;
        for (const [, count] of entries) total += count;
    }
    if (total === meta.totalCount) return meta.directories;
}

// 只有目录筛选时，可从摘要直接确定页码。组合筛选仍要计数，但可跳过整块无关目录。
export async function readPage(db, meta, options) {
    const { count = 50, start = 0, countOnly, includeSubdirFiles, filesOnly } = options;
    const indexLastUpdated = meta.lastUpdated;
    const query = createIndexQuery(options, { indexLastUpdated });
    const { prefix } = query;
    const keys = chunkKeys(meta);
    if (!query.matches && countOnly && !prefix) {
        return { success: true, totalCount: meta.totalCount, indexLastUpdated };
    }

    const directories = new Map();
    const selected = [];
    let offset = count === -1 ? 0 : Math.max(start, 0);
    let remaining = count === -1 ? Infinity : Math.max(count, 1);
    let totalCount = 0;
    let directFileCount = 0;
    const summary = readDirectorySummary(meta);
    const useSummary = summary && !query.matches && !options.collector;
    for (const [i, key] of keys.entries()) {
        if (filesOnly && remaining <= 0) break;
        const entries = summary?.[i];
        if (entries && prefix && !entries.some(([dir]) => dir.startsWith(prefix))) continue;
        if (useSummary) {
            let matches = 0;
            for (const [dir, size] of entries) {
                if (!dir.startsWith(prefix)) continue;
                if (includeSubdirFiles || dir === prefix) matches += size;
                if (filesOnly) continue;
                totalCount += size;
                if (dir === prefix) directFileCount += size;
                else {
                    const child = dir.slice(0, dir.indexOf('/', prefix.length));
                    directories.set(child, (directories.get(child) || 0) + size);
                }
            }
            if (countOnly || !matches || remaining <= 0) continue;
            if (matches <= offset && !selected.length) {
                offset -= matches;
                continue;
            }
            remaining -= matches - (selected.length === 0 ? offset : 0);
        }
        selected.push({ key, expected: entries?.reduce((sum, [, size]) => sum + size, 0) });
    }

    // 索引按时间倒序保存，升序时反向读取分块，块内顺序由查询处理。
    if (query.ascending) selected.reverse();
    // 依次消费小批量分块，避免筛选一页文件时在内存中保留整套索引。
    const page = useSummary && offset !== start
        ? createIndexQuery({ ...options, start: offset }, { indexLastUpdated }) : query;
    let scanned = 0;
    for (let i = 0; i < selected.length; i += 2) {
        const chunks = await Promise.all(selected.slice(i, i + 2).map(({ key }) => readChunk(db, key)));
        for (const [j, chunk] of chunks.entries()) {
            if (summary && chunk.length !== selected[i + j].expected) throw new Error('Incomplete index chunk');
            scanned += chunk.length;
            // 目录摘要可逐块校验长度；没有摘要的旧索引仍需校验完整记录数。
            if (page.append(chunk) && summary) return page.result();
        }
    }
    if (!summary && scanned !== meta.totalCount) throw new Error('Incomplete index chunks');
    const result = page.result();
    if (!useSummary || filesOnly) return result;
    if (countOnly) return { ...result, totalCount };
    return {
        ...result, totalCount, directFileCount, directories: [...directories.keys()], directFolderCount: directories.size,
        directoryCounts: options.withDirectoryCounts ? Object.fromEntries(directories) : undefined,
    };
}

export async function publish(db, files, { meta, baseVersion, chunks, operations = [], rebuiltAt, lastOperationAt }) {
    const version = Date.now() + '_' + crypto.randomUUID();
    const oldKeys = chunks ? chunkKeys(meta) : meta?.keys || [];
    const parts = partition(files, chunks || [], oldKeys);
    const keys = parts.map((part, i) => part.key || CHUNK_PREFIX + version + '_' + i);
    const now = Date.now();
    const writes = parts.flatMap((part, i) => part.key ? [] : [{ key: keys[i], files: part.files }]);
    // 先给分块写入、版本检查和冲突时的回收留出额度，剩余额度再用于清理旧数据。
    const cleanupBudget = db.background ? db.remaining - writes.length * 2 - (chunks ? 2 : 3) : Infinity;
    if (cleanupBudget < 0) return { success: false, deferred: true };
    if (meta) await collectRetired(db, meta, cleanupBudget);
    const applied = { ...meta?.applied };
    for (const op of operations) applied[op.id] = now;
    const retired = { ...meta?.retired };
    // 失败的写入可能留下未发布的分块。完整重建时将它们一并纳入延迟回收。
    if (!chunks) {
        const page = await db.list({ prefix: CHUNK_PREFIX, limit: 1000 });
        for (const { name } of page.keys) {
            if (/^manage@index_(?:\d+_[a-f0-9-]+_)?\d+$/.test(name)) retired[name] ??= now;
        }
    }
    for (const key of oldKeys) {
        if (!keys.includes(key)) retired[key] = now;
    }
    const usage = summarizeFiles(files);
    const manifest = {
        ...usage, totalSizeMB: Math.round(usage.totalSizeMB * 100) / 100,
        version, lastUpdated: now, chunkSize: CHUNK_SIZE,
        keys, chunkCount: keys.length, directories: directorySummary(parts), retired, applied, rebuiltAt, lastOperationAt,
    };
    // 先写不可变分块，最后切换清单。发布失败时仍能读取上一次完整快照。
    const staged = [];
    try {
        await mapLimited(writes, async ({ key, files }) => {
            // 重建期间新增的文件还没有序列化，和临时页中的记录一起发布。
            const data = files.some(file => file.encoded)
                ? '[' + files.map(file => file.encoded ?? JSON.stringify(file)).join(',') + ']'
                : JSON.stringify(files);
            await db.put(key, data);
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
    const result = { success: true, metadata: manifest, indexedCount: files.length, lastUpdated: now };
    if (chunks) result.chunks = parts.map(part => part.files);
    return result;
}

// 定时任务在没有新写入时也要回收旧数据。清理后切换版本，避免并发发布再带回已删除的键。
export async function pruneSnapshot(db, meta) {
    if (Date.now() - meta.lastUpdated < MERGE_INTERVAL_MS || db.remaining < 4) return;
    const baseVersion = versionOf(meta);
    // 写清单超时时无法确定是否已发布。等同步窗口过去，再回收未被当前清单引用的版本分块。
    const cutoff = Date.now() - RETENTION_MS;
    const page = await db.list({ prefix: CHUNK_PREFIX, limit: 1000 });
    const active = new Set(chunkKeys(meta));
    meta.retired ??= {};
    for (const { name } of page.keys) {
        const match = /^manage@index_(\d+)_[a-f0-9-]+_\d+$/.exec(name);
        if (match && Number(match[1]) < cutoff && !active.has(name)) {
            meta.retired[name] ??= Number(match[1]);
        }
    }
    if (!await collectRetired(db, meta, db.remaining - 2)) return;
    if (await getIndexVersion(db) !== baseVersion) return;
    await db.put(META_KEY, JSON.stringify({ ...meta, version: Date.now() + '_' + crypto.randomUUID() }));
}

// 只清理从已发布清单读到的记录，未成功发布的操作始终可重试。
async function collectRetired(db, meta, budget) {
    const cutoff = Date.now() - RETENTION_MS;
    const expired = [];
    let changed = false;
    for (const [key, timestamp] of Object.entries(meta.retired || {})) {
        if (timestamp >= cutoff) continue;
        if (key.startsWith(OPERATION_PREFIX)) {
            delete meta.retired[key];
            changed = true;
        } else if (key.startsWith(CHUNK_PREFIX) && expired.length < 40 && !meta.keys?.includes(key)) {
            expired.push(key);
        }
    }
    const ids = Object.keys(meta.applied || {}).filter(id => meta.applied[id] < cutoff).slice(0, MERGE_LIMIT * 2);
    if ((!expired.length && !ids.length) || expired.length + ids.length + 1 > budget) return changed;
    if (await getIndexVersion(db) !== versionOf(meta)) return;
    await mapLimited(expired, async key => {
        await db.delete(key);
        delete meta.retired[key];
    });
    // KV.list 可能仍返回刚删除的日志，而 get 已经读不到值。保留键名一个同步窗口，避免重复合并。
    meta.retired ??= {};
    await mapLimited(ids, async id => {
        const key = OPERATION_PREFIX + id;
        await db.delete(key);
        meta.retired[key] = Date.now();
        delete meta.applied[id];
    });
    return true;
}

// 先列出键名，查询可据此决定是否使用现有快照，无需逐条读取日志。
export async function pendingOperationIds(db, meta, since) {
    const ids = [];
    let cursor;
    do {
        const page = await db.list({ prefix: OPERATION_PREFIX, limit: 1000, cursor });
        for (const { name } of page.keys) {
            const id = name.slice(OPERATION_PREFIX.length);
            if (meta?.applied?.[id] || meta?.retired?.[name]) continue;
            // 重建前的日志仍留给常规合并核对，不能仅凭时间戳将迟到的操作标记为已处理。
            if (since && Number(id.split('_', 1)[0]) < since) continue;
            ids.push(id);
            if (ids.length > MERGE_LIMIT) break;
        }
        if (page.list_complete === false && (!page.cursor || cursor === page.cursor)) {
            throw new Error('Incomplete operation listing');
        }
        cursor = page.cursor;
    } while (cursor && ids.length <= MERGE_LIMIT);
    return { ids: ids.slice(0, MERGE_LIMIT), more: ids.length > MERGE_LIMIT };
}

export function readOperations(db, ids) {
    return mapLimited(ids, async id => {
        const value = await db.get(OPERATION_PREFIX + id);
        if (!value) throw new Error('Pending operation unavailable');
        return { ...JSON.parse(value), id };
    });
}

export function newestFirst(a, b) {
    return b.metadata.TimeStamp - a.metadata.TimeStamp;
}

function collectChanges(files, operations, meta) {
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
    return { changes, lastOperationAt: Math.max(previous, operations.at(-1).timestamp) };
}

// 扫描开始时已合并的日志不会再次执行。KV.list 仍可能返回变更前的文件，
// 仅对这些日志涉及的路径沿用已发布结果，避免覆盖删除、移动和标签更新。
export async function recentSnapshotFiles(db, meta, startedAt) {
    const ids = Object.keys(meta?.applied || {}).filter(id => meta.applied[id] >= startedAt - RETENTION_MS);
    if (!ids.length) return { files: [] };
    if (ids.length > MERGE_LIMIT) return null;
    const operations = await readOperations(db, ids);
    const { changes } = collectChanges([], operations, meta);
    const files = [];
    let scanned = 0;
    for (const key of chunkKeys(meta)) {
        const chunk = await readChunk(db, key);
        scanned += chunk.length;
        for (const file of chunk) {
            if (changes.has(file.id)) files.push(file);
        }
    }
    if (scanned !== meta.totalCount) throw new Error('Incomplete index chunks');
    return { changes, files };
}

// 一批操作只建立一次变更表，未变化的文件保留原对象，供分块复用。
export async function applyOperations(db, files, operations, meta) {
    const { changes, lastOperationAt } = collectChanges(files, operations, meta);
    const lateIds = [];
    for (const [id, metadata] of changes) {
        if (metadata === undefined) lateIds.push(id);
    }
    // 额度不足时整批留给下次请求，避免核对到一半才中断。
    if (db.background && lateIds.length <= 300 && lateIds.length > db.remaining - 2) return null;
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
            changes.set(id, record?.metadata || null);
        });
    }
    // 更新标签或描述时保留原位置，避免同一毫秒上传的文件在翻页时重复或遗漏。
    const updated = [];
    for (const file of files) {
        if (!changes.has(file.id)) {
            updated.push(file);
            continue;
        }
        const metadata = changes.get(file.id);
        if (metadata && metadata.TimeStamp === file.metadata.TimeStamp) {
            updated.push({ id: file.id, metadata: stripSensitiveMetadataInPlace(metadata) });
            changes.delete(file.id);
        }
    }
    for (const [id, metadata] of changes) {
        if (metadata) updated.push({ id, metadata: stripSensitiveMetadataInPlace(metadata) });
    }
    updated.sort(newestFirst);
    return { files: updated, lastOperationAt };
}
