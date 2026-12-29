import { databaseFailure } from '../errors.js';

// 单条写入和恢复共用列顺序、字段转换和覆盖规则。SQL 标识符只来自这里的固定列名。
const fileColumns = [
    'id', 'value', 'metadata', 'file_name', 'file_type', 'file_size',
    'upload_ip', 'upload_address', 'list_type', 'timestamp', 'label', 'directory',
    'channel', 'channel_name', 'tg_file_id', 'tg_chat_id', 'tg_bot_token', 'is_chunked',
];

function fileValues(id, value, metadata = {}) {
    return [
        id, value || '', JSON.stringify(metadata),
        metadata.FileName || null, metadata.FileType || null, metadata.FileSize || null,
        metadata.UploadIP || null, metadata.UploadAddress || null, metadata.ListType || null,
        metadata.TimeStamp || null, metadata.Label || null, metadata.Directory || null,
        metadata.Channel || null, metadata.ChannelName || null, metadata.TgFileId || null,
        // 保留旧表的两个凭据列，写入时始终清空。
        null, null, metadata.IsChunked ? 1 : 0,
    ];
}

function settingValues(key, value) {
    return [key, value, key.split('@')[1]];
}

function statements(insert, columns, conflict = '') {
    const target = insert + ' (' + columns.join(', ') + ')';
    const params = columns.map(() => '?').join(', ');
    const fields = columns.map((_, index) => `json_extract(value, '$[${index}]')`).join(', ');
    // WHERE 1 用于消除 SQLite 在 SELECT 后解析 ON CONFLICT 时的 JOIN 歧义。
    return {
        single: `${target} VALUES (${params}) ${conflict}`,
        batch: `${target} SELECT ${fields} FROM json_each(?) WHERE 1 ${conflict}`,
    };
}

const fileFields = fileColumns.slice(1);
const updates = fileFields.map(column => `${column} = excluded.${column}`);
const files = statements('INSERT INTO files', fileColumns, 'ON CONFLICT(id) DO UPDATE SET ' + updates.join(', '));
const settings = statements('INSERT OR REPLACE INTO settings', ['key', 'value', 'category']);
// 恢复重试时跳过内容完全相同的记录。也比较拆分列，确保旧记录仍可补齐字段、清除旧凭据。
const fileChanged = ' WHERE ' + fileFields.map(column => `files.${column} IS NOT excluded.${column}`).join(' OR ');

export function putFile(db, id, value, metadata) {
    return db.prepare(files.single).bind(...fileValues(id, value, metadata)).run();
}

export function putSetting(db, key, value) {
    return db.prepare(settings.single).bind(...settingValues(key, value)).run();
}

// 管理端每批 100 条。分块清单和大设置还要按 UTF-8 字节数拆分，单条大记录沿用普通写入。
const maxRows = 100;
const maxBytes = 512 * 1024;
const encoder = new TextEncoder();

export async function restoreBatch(db, type, records) {
    const sql = type === 'files' ? files : settings;
    const values = type === 'files' ? fileValues : settingValues;
    const condition = type === 'files' ? fileChanged : '';
    const failures = [];
    // 每次二分最多增加两条 SQL，给鉴权、初始化和正常批次留出查询额度。
    let splitsLeft = 15;
    let unavailable;

    async function write(rows) {
        if (unavailable) {
            for (const { record } of rows) failures.push({ record, error: unavailable });
            return;
        }
        try {
            if (rows.length === 1) {
                await db.prepare(sql.single + condition).bind(...rows[0].params).run();
            } else {
                const payload = '[' + rows.map(row => row.json).join(',') + ']';
                await db.prepare(sql.batch + condition).bind(payload).run();
            }
        } catch (error) {
            // 一条 INSERT 失败会整体回滚。只拆分失败的批次，不重写已成功的部分。
            if (databaseFailure(error) || /unavailable|timeout|too many (?:sql )?queries/i.test(error.message)) {
                unavailable = error;
            } else if (rows.length > 1 && splitsLeft > 0) {
                splitsLeft--;
                const middle = Math.floor(rows.length / 2);
                await write(rows.slice(0, middle));
                await write(rows.slice(middle));
                return;
            }
            for (const { record } of rows) failures.push({ record, error });
        }
    }

    let rows = [];
    let bytes = 2; // JSON 数组的左右方括号
    for (const record of records) {
        const params = values(record.key, record.value, record.metadata);
        const json = JSON.stringify(params);
        const size = encoder.encode(json).byteLength;
        if (rows.length && (rows.length >= maxRows || bytes + size + 1 > maxBytes)) {
            await write(rows);
            rows = [];
            bytes = 2;
        }
        bytes += size + (rows.length ? 1 : 0);
        rows.push({ record, params, json });
    }
    if (rows.length) await write(rows);
    return failures;
}
