import { getExpiresAt } from '../../fileExpiryHelpers.js';

// 查询表达式与 idx_files_expires 一致，清理和统计使用相同的重试截止时间。
const DUE = `json_extract(metadata, '$.ExpiresAt') <= ?
    AND COALESCE(json_extract(metadata, '$.ExpiryCleanupRetryAt'), 0) <= ?`;
const UNCHANGED = `id = ? AND json_extract(metadata, '$.ExpiresAt') = ?
    AND json_extract(metadata, '$.TimeStamp') IS ?`;

export class D1Expiry {
    #db;
    #store;

    constructor(binding, store) {
        this.#store = store;
        this.#db = binding;
    }

    // 确认记录、删除存储对象、条件删除记录。
    requestsPerFile = 3;

    async list(cutoff, limit) {
        const { results } = await this.#db.prepare(`
            SELECT id AS fileId FROM files WHERE ${DUE}
            ORDER BY json_extract(metadata, '$.ExpiresAt') LIMIT ?
        `).bind(cutoff, cutoff, limit).all();
        return results;
    }

    async confirm({ fileId }, cutoff) {
        const record = await this.#store.getFile(fileId);
        if (!record) return null;
        const expiresAt = getExpiresAt(record.metadata);
        return expiresAt !== null && expiresAt <= cutoff ? { fileId, record, expiresAt } : null;
    }

    async deleteIfUnchanged({ fileId, expiresAt, record }) {
        const result = await this.#db.prepare(`DELETE FROM files WHERE ${UNCHANGED}`)
            .bind(fileId, expiresAt, record.metadata.TimeStamp ?? null).run();
        return result.meta.changes > 0;
    }

    async defer({ fileId, expiresAt, record }, retryAt) {
        await this.#db.prepare(`
            UPDATE files SET metadata = json_set(metadata, '$.ExpiryCleanupRetryAt', ?) WHERE ${UNCHANGED}
        `).bind(retryAt, fileId, expiresAt, record.metadata.TimeStamp ?? null).run();
    }

    async count(cutoff) {
        const { count } = await this.#db.prepare(`SELECT COUNT(*) AS count FROM files WHERE ${DUE}`)
            .bind(cutoff, cutoff).first();
        return { count, capped: false };
    }
}
