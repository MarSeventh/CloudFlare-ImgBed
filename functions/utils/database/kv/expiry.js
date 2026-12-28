import { getExpiresAt, isMissingRecord } from '../../fileExpiryHelpers.js';

export const EXPIRY_MARKER_PREFIX = 'manage@expiry@';
// 时间戳补零到 13 位，保证标记键按到期时间排序。
const MARKER_TIME_WIDTH = 13;
const MAX_COUNTED_MARKERS = 1000;

export function buildExpiryMarkerKey(expiresAt, fileId) {
    return `${EXPIRY_MARKER_PREFIX}${String(expiresAt).padStart(MARKER_TIME_WIDTH, '0')}@${fileId}`;
}

// 解析到期标记键，格式不符时返回 null
function parseExpiryMarkerKey(key) {
    if (!key.startsWith(EXPIRY_MARKER_PREFIX)) {
        return null;
    }
    const rest = key.slice(EXPIRY_MARKER_PREFIX.length);
    const separator = rest.indexOf('@');
    const expiresAt = Number(rest.slice(0, separator));
    const fileId = rest.slice(separator + 1);
    if (separator !== MARKER_TIME_WIDTH || !Number.isFinite(expiresAt) || !fileId) {
        return null;
    }
    return { expiresAt, fileId };
}

export class KVExpiry {
    #store;

    constructor(store) {
        this.#store = store;
    }

    // 确认记录、删除存储对象、复核并删除记录、删除标记。
    requestsPerFile = 5;

    async removeMarker(key) {
        try {
            await this.#store.delete(key);
        } catch (error) {
            // 文件已更新，残留标记由下次到期清理回收。
            console.warn('Failed to remove expiry marker:', error);
        }
    }

    async list(cutoff, limit) {
        const { keys } = await this.#store.list({ prefix: EXPIRY_MARKER_PREFIX, limit });
        const due = [];
        for (const { name } of keys) {
            const marker = parseExpiryMarkerKey(name);
            if (marker && marker.expiresAt > cutoff) break;
            due.push({ key: name, fileId: marker?.fileId, expiresAt: marker?.expiresAt });
        }
        return due;
    }

    async confirm(item, cutoff, existing) {
        const { key, fileId } = item;
        if (!fileId) {
            await this.#store.delete(key);
            return null;
        }
        const found = await this.#store.getWithMetadata(fileId);
        const record = isMissingRecord(found) ? null : found;
        const expiresAt = getExpiresAt(record?.metadata);
        // 重试标记可以晚于文件到期时间。更早的标记属于续期前的记录。
        if (record && (expiresAt === null || expiresAt > item.expiresAt)) {
            if (expiresAt !== null) await this.#store.put(buildExpiryMarkerKey(expiresAt, fileId), '');
            await this.#store.delete(key);
            return null;
        }
        // 同一文件可能同时有到期和重试标记，只删除一次存储对象。
        if (existing) {
            existing.markerKeys.push(key);
            return null;
        }
        return { fileId, record, expiresAt, markerKeys: [key] };
    }

    // 先登记整批过期记录，失败时保留文件和标记以便下次重试。
    prepareRemoval(targets) {
        return this.#store.index.recordBatch('batch_remove', { fileIds: targets.map(target => target.fileId) });
    }

    async deleteIfUnchanged({ fileId, record, expiresAt }) {
        // KV 不支持条件删除，删除前再核对一次记录。
        const current = await this.#store.getWithMetadata(fileId);
        if (isMissingRecord(current)) return true;
        if (getExpiresAt(current.metadata) !== expiresAt || current.metadata?.TimeStamp !== record.metadata?.TimeStamp) {
            return false;
        }
        await this.#store.delete(fileId);
        return true;
    }

    async defer({ fileId, markerKeys }, retryAt) {
        const retryKey = buildExpiryMarkerKey(retryAt, fileId);
        await this.#store.put(retryKey, '');
        for (const key of markerKeys) {
            if (key !== retryKey) await this.#store.delete(key);
        }
    }

    async finish({ markerKeys }) {
        for (const key of markerKeys) await this.removeMarker(key);
    }

    // 一次最多列出 1000 个标记，续期或删除后残留的标记会暂时计入统计。
    async count(cutoff) {
        const { keys, list_complete } = await this.#store.list({ prefix: EXPIRY_MARKER_PREFIX, limit: MAX_COUNTED_MARKERS });
        const fileIds = new Set();
        for (const { name } of keys) {
            const marker = parseExpiryMarkerKey(name);
            if (marker && marker.expiresAt > cutoff) return { count: fileIds.size, capped: false };
            fileIds.add(marker?.fileId ?? name);
        }
        return { count: fileIds.size, capped: list_complete === false };
    }
}
