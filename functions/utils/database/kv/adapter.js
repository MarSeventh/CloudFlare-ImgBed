import { effectiveListType } from '../../fileStatus.js';
import { listPublicFiles, pickRandomFile } from './publicFiles.js';
import { KVExpiry, buildExpiryMarkerKey } from './expiry.js';
import { getExpiresAt } from '../../fileExpiryHelpers.js';
import { stripSensitiveMetadata } from '../../metadata/metadataSecurity.js';
import { extractDirectory, queryIndexFiles } from '../queryIndexFiles.js';
import {
    normalizeChannel, incrementStat, createUploadTrendAccumulator, addUploadTrendPoint, finalizeUploadTrend
} from '../uploadTrend.js';
import { META_KEY, listRecords, mapLimited, newestFirst, readUsage } from './snapshot.js';
import { KVFileIndex } from './fileIndex.js';

const INITIAL_USAGE_KEY = 'manage@index@initialUsage';

export class KVAdapter {
    #kv;

    constructor(kv, waitUntil) {
        this.#kv = kv;
        this.expiry = new KVExpiry(this);
        this.index = new KVFileIndex(kv, waitUntil);
    }

    type = 'kv';
    storesChunkData = true;
    metadataLimit = 1024;
    deleteBatchSize = 20;

    // 未完成的分块保留一小时，供合并阶段重试。
    putUploadChunk(key, data, metadata) {
        return this.put(key, data, { metadata, expirationTtl: 3600 });
    }

    async deleteUploadChunks(keys) {
        // 大批量删除会耗尽单次请求的 KV 操作额度，剩余分块由一小时的 TTL 回收。
        await mapLimited(keys.slice(0, 500), key => this.delete(key));
    }

    async queryFiles(options = {}) {
        const result = await this.index.merge({ query: options });
        if (result.page) return result.page;
        if (result.success) {
            const { files, lastUpdated } = result.index;
            return queryIndexFiles(files, options, { indexLastUpdated: lastUpdated });
        }
        if (!options.fallbackToDatabase && !result.more) throw new Error(result.error);
        const directory = options.directory || '';
        const prefix = directory && !directory.endsWith('/') ? directory + '/' : directory;
        const files = await listRecords(this, prefix);
        return queryIndexFiles(files, options, { indexed: false });
    }

    async getFileStats(options = {}) {
        const result = await this.index.merge();
        let index = result.index;
        if (!result.success) {
            // 上传后，索引清单、分块和操作日志可能先后可见。回查文件记录只用于本次统计，不覆盖索引。
            const { totalCount, lastUpdated } = result.metadata || {};
            let files;
            try {
                files = await listRecords(this);
            } catch (error) {
                console.error('Failed to list file records for statistics:', error);
            }
            // 索引读取异常时，不能用空列表把已知的文件总数覆盖为 0。
            if (!files || (!files.length && !result.more && !result.conflict)) {
                if (!options.trendOnly && Number.isSafeInteger(totalCount) && totalCount > 0) {
                    return { success: true, partial: true, totalFiles: totalCount, lastUpdated };
                }
                return { success: false, error: 'Index unavailable' };
            }
            files.sort(newestFirst);
            index = { files, totalCount: files.length, lastUpdated: lastUpdated ?? Date.now() };
        }
        const publicRecord = file => file && { id: file.id, metadata: stripSensitiveMetadata(file.metadata) };
        // 统计各渠道文件数量
        const channelStats = Object.create(null);
        const directoryStats = Object.create(null);
        const typeStats = Object.create(null);
        const uploadTrend = createUploadTrendAccumulator(index.files, options);

        index.files.forEach(file => {
            const metadata = file.metadata || {};
            const channel = normalizeChannel(metadata.Channel);
            addUploadTrendPoint(uploadTrend, metadata, channel);
            if (options.trendOnly) return;

            // 渠道统计
            incrementStat(channelStats, channel);

            // 目录统计
            const dir = metadata.Directory || extractDirectory(file.id) || '/';
            incrementStat(directoryStats, dir);

            incrementStat(typeStats, effectiveListType(metadata));
        });
        if (options.trendOnly) return { success: true, uploadTrend: finalizeUploadTrend(uploadTrend) };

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
    }

    async getFileMeta({ refresh = false } = {}) {
        let meta = JSON.parse(await this.get(META_KEY));
        if (refresh) {
            const usage = await readUsage(this, meta);
            // 首次启用容量限制时可能还没有索引，供后续上传检查阈值。正常索引建立后优先使用其统计。
            if (!meta) await this.put(INITIAL_USAGE_KEY, JSON.stringify(usage));
            return { success: true, ...usage };
        }
        if (!meta) meta = JSON.parse(await this.get(INITIAL_USAGE_KEY));
        if (!meta) return { success: false, error: 'Index unavailable' };
        const { totalCount, totalSizeMB, channelStats, lastUpdated } = meta;
        return { success: true, totalCount, totalSizeMB, channelStats, lastUpdated };
    }

    async listDirectories() {
        const result = await this.index.merge({ directoriesOnly: true });
        if (result.directories) return result.directories;
        if (!result.success && !result.more) throw new Error(result.error);
        const files = result.more ? await listRecords(this) : result.index.files;
        const directories = new Set(files.map(file => file.metadata.Directory || extractDirectory(file.id)));
        return [...directories];
    }

    listPublicFiles(options) {
        return listPublicFiles(this, options);
    }

    pickRandomFile(options) {
        return pickRandomFile(this, options);
    }

    listUploadIPs(start, count) {
        // 索引按上传时间倒序排列，首次遇到的地址就是该 IP 最近一次上传的归属地。
        const groups = new Map();
        const collector = {
            append(chunk) {
                for (const { metadata } of chunk) {
                    const ip = metadata?.UploadIP;
                    if (!ip) continue;
                    const group = groups.get(ip);
                    if (group) group.count++;
                    else groups.set(ip, { ip, address: metadata.UploadAddress || '未知', count: 1 });
                }
            },
            result() {
                return [...groups.values()].sort((a, b) => b.count - a.count).slice(start, start + count);
            }
        };
        return this.queryFiles({ collector });
    }

    listFilesByIP(ip, start, count, order) {
        const files = [];
        let total = 0;
        const collector = {
            ascending: order === 'asc',
            append(chunk) {
                for (let i = 0; i < chunk.length; i++) {
                    const file = chunk[this.ascending ? chunk.length - 1 - i : i];
                    if (file.metadata?.UploadIP !== ip) continue;
                    if (total >= start && files.length < count) files.push(file);
                    total++;
                }
            },
            result() {
                return { files, total };
            }
        };
        return this.queryFiles({ collector });
    }

    // KV 仍逐条写入，沿用 put 的到期标记和原有并发行为。
    async restoreBatch(type, records) {
        const results = await Promise.allSettled(records.map(({ key, value, metadata }) =>
            this.put(key, value, type === 'files' ? { metadata } : undefined)
        ));
        const failures = [];
        results.forEach((result, index) => {
            if (result.status === 'rejected') failures.push({ record: records[index], error: result.reason });
        });
        return failures;
    }

    // 先写新标记，再保存文件。记录写入失败时，清理任务可以识别多余的标记。
    async put(key, value, options = {}) {
        const expiresAt = key.startsWith('manage@') ? null : getExpiresAt(options.metadata);
        if (expiresAt !== null && expiresAt !== options.previousExpiresAt) {
            await this.#kv.put(buildExpiryMarkerKey(expiresAt, key), '');
        }
        const { previousExpiresAt, ...storageOptions } = options;
        const result = await this.#kv.put(key, value, storageOptions);
        if (previousExpiresAt != null && previousExpiresAt !== expiresAt) {
            await this.expiry.removeMarker(buildExpiryMarkerKey(previousExpiresAt, key));
        }
        return result;
    }

    async updateFileMetadata(fileId, record, metadata) {
        await this.put(fileId, record.value, { metadata, previousExpiresAt: getExpiresAt(record.metadata) });
        return true;
    }

    async updateUploadLabel(fileId, metadata, label, savedAt) {
        // Workers KV 同一个键每秒只能写一次。只在审核完成得较快且确实要改标签时等待。
        const delay = savedAt + 1000 - Date.now();
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        try {
            const current = await this.getWithMetadata(fileId);
            if (current?.metadata?.TimeStamp !== metadata.TimeStamp || current.metadata.Label !== metadata.Label) return false;
            // 到期时间未变，不重复写入清理标记。
            await this.#kv.put(fileId, current.value, { metadata: { ...current.metadata, Label: label } });
            return true;
        } catch (error) {
            // 审核写回失败会跳过上传收尾。核对原记录后，只补记 KV 实际保存的版本。
            const saved = await this.getWithMetadata(fileId).catch(() => null);
            if (saved?.metadata && Object.entries(metadata).every(([key, value]) =>
                key === 'Label' || JSON.stringify(saved.metadata[key]) === JSON.stringify(value))) {
                await this.index.recordBatch('batch_add', { files: [{ fileId, metadata: saved.metadata }] });
            }
            throw error;
        }
    }

    get(key, options = {}) {
        return this.#kv.get(key, options);
    }

    getWithMetadata(key, options = {}) {
        return this.#kv.getWithMetadata(key, options);
    }

    delete(key, options = {}) {
        return this.#kv.delete(key, options);
    }

    list(options = {}) {
        return this.#kv.list(options);
    }

    async deleteFile(fileId, metadata) {
        await this.delete(fileId);
        const expiresAt = getExpiresAt(metadata);
        if (expiresAt !== null) await this.expiry.removeMarker(buildExpiryMarkerKey(expiresAt, fileId));
    }

    async removeFileRecord(fileId, record, { ifUnchanged = false } = {}) {
        // KV 不支持条件删除，强制清理元数据前额外核对版本。
        if (ifUnchanged) {
            const current = await this.getWithMetadata(fileId);
            if (current?.value !== record.value || JSON.stringify(current.metadata) !== JSON.stringify(record.metadata)) return false;
        }
        await this.deleteFile(fileId, record.metadata);
        return true;
    }

    async moveFile(fileId, newFileId, record, metadata) {
        await this.put(newFileId, record.value, { metadata });
        try {
            await this.deleteFile(fileId, metadata);
            return true;
        } catch (error) {
            // 删除源记录的请求可能已成功，不能再撤销目标文件。
            console.error('Could not confirm source deletion:', error);
            return false;
        }
    }
}
