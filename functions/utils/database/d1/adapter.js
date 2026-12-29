import { listPublicFiles, pickRandomFile } from './publicFiles.js';
import { D1Expiry } from './expiry.js';
import { readNativeFiles, listNativeFilesByIP, listNativeUploadIPs } from './nativeFileQuery.js';
import { getNativeFileInfo, getNativeDirectories, getNativeFileMeta } from './nativeFileStats.js';

// D1 的 LIKE 模式最多 50 字节；按 Unicode 码点计算前缀范围，保持字面匹配并使用主键索引。
function getPrefixUpperBound(prefix) {
    const chars = Array.from(prefix);
    while (chars.length) {
        const last = chars.pop().codePointAt(0);
        if (last < 0x10ffff) {
            return chars.join('') + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
        }
    }
    return null;
}

// 合法的旧 JSON 可能使用 1.0、Unicode 转义等写法，重新序列化后文本会改变。
// 随记录保留读取时的原文作为条件写入依据，不参与对象展开或接口序列化。
const rawMetadata = Symbol('rawMetadata');

function decodeFile(row) {
    if (!row) return null;
    const record = { value: row.value, metadata: JSON.parse(row.metadata || '{}') };
    Object.defineProperty(record, rawMetadata, { value: row.metadata });
    return record;
}

function originalMetadata(record) {
    return record[rawMetadata] ?? JSON.stringify(record.metadata);
}

// Cloudflare D1 和 Node 的 SQLite 共用文件表和查询逻辑。
export class D1Database {
    #db;

    constructor(binding) {
        this.#db = binding;
        this.expiry = new D1Expiry(binding, this);
    }

    type = 'd1';
    storesChunkData = false;
    deleteBatchSize = 10;

    // 分块可能超过单行大小限制，文件表只记录上传状态。
    putUploadChunk(key, data, metadata) {
        return this.put(key, '', { metadata });
    }

    async deleteUploadChunks(keys) {
        // 按完整键名批量删除，避免匹配到同前缀的文件或其他上传会话。
        for (let i = 0; i < keys.length; i += 500) {
            await this.#db.prepare('DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))')
                .bind(JSON.stringify(keys.slice(i, i + 500))).run();
        }
    }

    queryFiles(options) {
        return readNativeFiles(this.#db, options);
    }

    getFileStats(options) {
        return getNativeFileInfo(this.#db, options);
    }

    getFileMeta({ channels } = {}) {
        return getNativeFileMeta(this.#db, channels);
    }

    listDirectories() {
        return getNativeDirectories(this.#db);
    }

    listPublicFiles(options) {
        return listPublicFiles(this.#db, options);
    }

    pickRandomFile(options) {
        return pickRandomFile(this.#db, options);
    }

    listUploadIPs(start, count) {
        return listNativeUploadIPs(this.#db, start, count);
    }

    listFilesByIP(ip, start, count, order) {
        return listNativeFilesByIP(this.#db, ip, start, count, order);
    }

    getChangeToken() {
        return this.#db.getChangeToken();
    }

    // 扫描也要覆盖缺少时间戳的旧文件，并单独报告损坏的元数据。
    async readScanPage(cursor, limit) {
        const { results } = await this.#db.prepare(`
            SELECT id, metadata FROM files
            WHERE id > ? AND id NOT GLOB 'manage@*'
            ORDER BY id LIMIT ?
        `).bind(cursor, limit).all();
        return results.map(({ id, metadata }) => {
            try {
                return { id, metadata: JSON.parse(metadata) };
            } catch {
                return { id, error: 'invalid metadata' };
            }
        });
    }

    putFile(fileId, value, options) {
        const metadata = options?.metadata || {};
        // 保留旧表的两个凭据列，写入时始终清空。
        return this.#db.prepare(`
            INSERT INTO files (
                id, value, metadata, file_name, file_type, file_size,
                upload_ip, upload_address, list_type, timestamp,
                label, directory, channel, channel_name,
                tg_file_id, tg_chat_id, tg_bot_token, is_chunked
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
            ON CONFLICT(id) DO UPDATE SET
                value = excluded.value, metadata = excluded.metadata, file_name = excluded.file_name,
                file_type = excluded.file_type, file_size = excluded.file_size, upload_ip = excluded.upload_ip,
                upload_address = excluded.upload_address, list_type = excluded.list_type, timestamp = excluded.timestamp,
                label = excluded.label, directory = excluded.directory, channel = excluded.channel,
                channel_name = excluded.channel_name, tg_file_id = excluded.tg_file_id,
                tg_chat_id = NULL, tg_bot_token = NULL, is_chunked = excluded.is_chunked
        `).bind(
            fileId, value || '', JSON.stringify(metadata),
            metadata.FileName || null, metadata.FileType || null, metadata.FileSize || null,
            metadata.UploadIP || null, metadata.UploadAddress || null, metadata.ListType || null,
            metadata.TimeStamp || null, metadata.Label || null, metadata.Directory || null,
            metadata.Channel || null, metadata.ChannelName || null, metadata.TgFileId || null,
            metadata.IsChunked ? 1 : 0
        ).run();
    }

    // 标签和描述编辑只改元数据及相应列。避免覆盖同名新文件，或重写未变化的索引列。
    async updateFileMetadata(fileId, record, metadata) {
        const fields = ['metadata = ?', 'tg_chat_id = NULL', 'tg_bot_token = NULL'];
        const values = [JSON.stringify(metadata)];
        const columns = { FileName: 'file_name', FileType: 'file_type', ListType: 'list_type' };
        for (const [key, column] of Object.entries(columns)) {
            if (record.metadata[key] !== metadata[key]) {
                fields.push(column + ' = ?');
                values.push(metadata[key] || null);
            }
        }
        const result = await this.#db.prepare(`
            UPDATE files SET ${fields.join(', ')}
            WHERE id = ? AND value IS ? AND metadata = ?
        `).bind(...values, fileId, record.value, originalMetadata(record)).run();
        return result.meta.changes > 0;
    }

    // 审核期间文件可能被替换或编辑。只写回当前上传的审核结果，避免重建整行及其他索引。
    async updateUploadLabel(fileId, metadata, label) {
        const result = await this.#db.prepare(`
            UPDATE files SET label = ?, metadata = json_set(metadata, '$.Label', ?)
            WHERE id = ? AND timestamp = ? AND label = ?
        `).bind(label, label, fileId, metadata.TimeStamp, metadata.Label).run();
        return result.meta.changes > 0;
    }

    async getFile(fileId) {
        const row = await this.#db.prepare('SELECT value, metadata FROM files WHERE id = ?').bind(fileId).first();
        return decodeFile(row);
    }

    // 远程数据库一次取回文件和访问所需的配置。用独立行区分文件和设置，避免拼接大字段。
    async readFileSnapshot(fileId) {
        const { results } = await this.#db.prepare(`
            SELECT NULL AS key, value, metadata FROM files WHERE id = ? AND id NOT GLOB 'manage@*'
            UNION ALL
            SELECT key, value, NULL FROM settings
            WHERE key IN ('manage@sysConfig@security', 'manage@sysConfig@upload')
        `).bind(fileId).all();
        const settings = new Map();
        let file = null;
        for (const row of results) {
            if (row.key === null) file = decodeFile(row);
            else settings.set(row.key, row.value);
        }
        return { file, settings };
    }

    deleteFile(fileId) {
        return this.#db.prepare('DELETE FROM files WHERE id = ?').bind(fileId).run();
    }

    // SQL 可在同一条 DELETE 中校验版本，普通删除也不能删掉并发上传的新记录。
    async removeFileRecord(fileId, record) {
        const result = await this.#db.prepare(
            'DELETE FROM files WHERE id = ? AND value IS ? AND metadata = ?'
        ).bind(fileId, record.value, originalMetadata(record)).run();
        return result.meta.changes > 0;
    }

    // 文件内容常存放在外部，单看 value 无法区分同路径覆盖。校验源版本与目标路径后原子改名。
    async moveFile(fileId, newFileId, record, metadata) {
        const result = await this.#db.prepare(
            `UPDATE files SET id = ?, metadata = ?, directory = ?, file_name = ?, tg_chat_id = NULL, tg_bot_token = NULL
             WHERE id = ? AND value IS ? AND metadata = ? AND NOT EXISTS (SELECT 1 FROM files WHERE id = ?)`
        ).bind(newFileId, JSON.stringify(metadata), metadata.Directory || null, metadata.FileName || null,
            fileId, record.value, originalMetadata(record), newFileId).run();
        if (!result.meta.changes) throw Object.assign(new Error('Source or destination changed'), { code: 'FILE_CHANGED' });
        return true;
    }

    putSetting(key, value) {
        const category = key.split('@')[1];
        return this.#db.prepare('INSERT OR REPLACE INTO settings (key, value, category) VALUES (?, ?, ?)')
            .bind(key, value, category).run();
    }

    async getSetting(key) {
        const row = await this.#db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
        return row ? row.value : null;
    }

    deleteSetting(key) {
        return this.#db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    }

    // 文件和设置都按主键翻页，多读一行判断是否还有下一页。
    async list(options = {}) {
        const { prefix, cursor } = options;
        const limit = options.limit || 1000;
        const settings = prefix?.startsWith('manage@');
        const column = settings ? 'key' : 'id';
        const select = settings ? 'SELECT key, value FROM settings' : 'SELECT id, metadata FROM files';
        const conditions = [];
        const params = [];
        if (prefix) {
            conditions.push(`${column} >= ?`);
            params.push(prefix);
            const upper = getPrefixUpperBound(prefix);
            if (upper !== null) {
                conditions.push(`${column} < ?`);
                params.push(upper);
            }
        }
        if (cursor) {
            conditions.push(`${column} > ?`);
            params.push(cursor);
        }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        const { results } = await this.#db.prepare(`${select}${where} ORDER BY ${column} LIMIT ?`)
            .bind(...params, limit + 1).all();
        const hasMore = results.length > limit;
        if (hasMore) results.pop();
        const keys = settings
            ? results.map(row => ({ name: row.key, value: row.value }))
            : results.map(row => ({ name: row.id, metadata: JSON.parse(row.metadata || '{}') }));
        return { keys, cursor: hasMore ? keys.at(-1).name : null, list_complete: !hasMore };
    }

    // 对外沿用统一键空间，manage@ 前缀的记录存入 settings 表。
    put(key, value, options) {
        if (key.startsWith('manage@')) return this.putSetting(key, value);
        return this.putFile(key, value, options);
    }

    async get(key) {
        if (key.startsWith('manage@')) return this.getSetting(key);
        const row = await this.getFile(key);
        return row ? row.value : null;
    }

    async getWithMetadata(key) {
        if (!key.startsWith('manage@')) return this.getFile(key);
        const value = await this.getSetting(key);
        return value === null ? null : { value, metadata: {} };
    }

    delete(key) {
        return key.startsWith('manage@') ? this.deleteSetting(key) : this.deleteFile(key);
    }
}
