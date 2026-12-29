import { FILE_DIRECTORY, FILE_TIMESTAMP, FILE_WHERE, FILE_STATUS, directoryOf } from './nativeFileFields.js';

// 与 idx_files_legacy 的部分索引谓词一致，避免兼容旧记录时扫描普通文件。
export const LEGACY_FILE_WHERE = "timestamp IS NULL OR directory = '' OR (directory IS NULL AND instr(id, '/') > 0)";

// 每个可汇总的筛选维度同时声明目录计数和逐文件条件。后者也用于旧记录和目录排序。
const blocked = `(${FILE_STATUS} = 'Block')`;
export const DIRECTORY_SCOPES = {
    all: { count: 'd.count', predicate: '' },
    blocked: { count: 'd.blocked_count', predicate: blocked },
    normal: { count: '(d.count - d.blocked_count)', predicate: `NOT ${blocked}` },
};

const ready = new WeakMap();

// 仅缓存已启用的统计。旧库可先使用目录和渠道汇总，状态统计就绪后再切换概览查询。
export async function getFileSummaryState(db) {
    const cached = ready.get(db);
    if (cached?.status_ready) return cached;
    if (!cached) {
        const table = await db.prepare('PRAGMA table_info(file_summary_state)').first();
        if (!table) return null;
    }
    const state = await db.prepare('SELECT * FROM file_summary_state WHERE ready = 1').first();
    if (state) ready.set(db, state);
    return state;
}

export async function hasFileSummaries(db) {
    return ready.has(db) || Boolean(await getFileSummaryState(db));
}

export async function getDirectoryRows(db, prefix = '', { includeLatest = true, scope = DIRECTORY_SCOPES.all } = {}) {
    if (!await hasFileSummaries(db)) return null;
    const access = scope.predicate ? `AND ${scope.predicate}` : '';
    // 仅子目录参与排序，当前目录即使有大量连续屏蔽文件也无需查找最新记录。
    const params = [];
    const latest = includeLatest ? `CASE WHEN d.directory = ? THEN 0 ELSE (
            SELECT timestamp FROM files
            WHERE files.directory IS nullif(d.directory, '') AND timestamp > 0
              AND id NOT GLOB 'manage@*' AND (files.directory IS NOT NULL OR instr(id, '/') = 0)
            ${access}
            ORDER BY timestamp DESC, id LIMIT 1
        ) END` : '0';
    if (includeLatest) params.push(prefix);
    if (prefix) params.push(prefix, prefix.slice(0, -1) + '0');
    // 同一次查询读取两组记录，迁移旧文件时不会跨快照重复计数。
    const query = db.prepare(`
        SELECT directory, ${scope.count} AS count, ${latest} AS latest, NULL AS id FROM file_directories d
        WHERE ${scope.count} > 0 ${prefix ? 'AND directory >= ? AND directory < ?' : ''}
        UNION ALL
        SELECT ${FILE_DIRECTORY}, 1, ${FILE_TIMESTAMP}, id
        FROM files INDEXED BY idx_files_legacy WHERE (${LEGACY_FILE_WHERE}) AND ${FILE_WHERE} ${access}
    `);
    const { results } = await (params.length ? query.bind(...params) : query).all();
    if (!results.some(item => item.id !== null)) return results;
    const rows = new Map();
    for (const item of results) {
        const directory = directoryOf(item);
        if (!directory.startsWith(prefix)) continue;
        const row = rows.get(directory) || { directory, count: 0, latest: 0 };
        row.count += item.count;
        if (item.id !== null) row.legacy = true;
        row.latest = Math.max(row.latest, item.latest);
        rows.set(directory, row);
    }
    return [...rows.values()];
}
