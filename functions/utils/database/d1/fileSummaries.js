import { FILE_DIRECTORY, FILE_TIMESTAMP, FILE_WHERE, directoryOf } from './nativeFileFields.js';

// 与 idx_files_legacy 的部分索引谓词一致，避免兼容旧记录时扫描普通文件。
export const LEGACY_FILE_WHERE = "timestamp IS NULL OR directory = '' OR (directory IS NULL AND instr(id, '/') > 0)";

const ready = new WeakMap();

// 仅缓存已启用的统计。旧库可先使用目录和渠道汇总，状态统计就绪后再切换概览查询。
export async function getFileSummaryState(db) {
    const cached = ready.get(db);
    if (cached?.status_ready) return cached;
    if (!cached) {
        const table = await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'file_summary_state'").first();
        if (!table) return null;
    }
    const state = await db.prepare('SELECT * FROM file_summary_state WHERE ready = 1').first();
    if (state) ready.set(db, state);
    return state;
}

export async function hasFileSummaries(db) {
    return ready.has(db) || Boolean(await getFileSummaryState(db));
}

export async function getDirectoryRows(db, prefix = '', { includeLatest = true } = {}) {
    if (!await hasFileSummaries(db)) return null;
    // 每个目录只取最新一条的时间。删除、移动最新文件时无需重算整个目录。
    const latest = includeLatest ? `(
            SELECT timestamp FROM files
            WHERE files.directory IS nullif(d.directory, '') AND timestamp > 0
              AND id NOT GLOB 'manage@*' AND (files.directory IS NOT NULL OR instr(id, '/') = 0)
            ORDER BY timestamp DESC, id LIMIT 1
        )` : '0';
    // 同一次查询读取两组记录，迁移旧文件时不会跨快照重复计数。
    const query = db.prepare(`
        SELECT directory, count, ${latest} AS latest, NULL AS id FROM file_directories d
        ${prefix ? 'WHERE directory >= ? AND directory < ?' : ''}
        UNION ALL
        SELECT ${FILE_DIRECTORY}, 1, ${FILE_TIMESTAMP}, id
        FROM files INDEXED BY idx_files_legacy WHERE (${LEGACY_FILE_WHERE}) AND ${FILE_WHERE}
    `);
    const { results } = await (prefix ? query.bind(prefix, prefix.slice(0, -1) + '0') : query).all();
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
