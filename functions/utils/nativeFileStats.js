import { getDatabase } from './databaseAdapter.js';
import { stripSensitiveMetadata } from './metadata/metadataSecurity.js';
import {
    FILE_WHERE, FILE_TIMESTAMP, FILE_DIRECTORY, FILE_CHANNEL, FILE_CHANNEL_NAME,
    FILE_LIST_TYPE, FILE_LABEL, directoryOf,
} from './nativeFileFields.js';
import {
    DAY_MS, incrementStat, normalizeChannel, createUploadTrendAccumulator,
    addUploadBucket, finalizeUploadTrend,
} from './uploadTrend.js';

// LIMIT -1 保留子查询边界，SQLite 分组时只需排序选出的列，避免拷贝整条 metadata。
async function directoryCounts(db) {
    // 只有缺少目录字段的旧记录才需要传回文件名来推算路径。
    const { results } = await db.prepare(`
        SELECT directory, id, COUNT(*) AS count FROM (
            SELECT ${FILE_DIRECTORY} AS directory,
                   CASE WHEN ${FILE_DIRECTORY} = '' AND instr(id, '/') > 0 THEN id END AS id
            FROM files WHERE ${FILE_WHERE} LIMIT -1
        ) GROUP BY directory, id
    `).all();
    const counts = Object.create(null);
    for (const row of results) {
        incrementStat(counts, directoryOf(row) || '/', row.count);
    }
    return counts;
}

export async function getNativeDirectories(context) {
    const counts = await directoryCounts(getDatabase(context.env).db);
    return Object.keys(counts).filter(directory => directory !== '/');
}

async function getTimeBounds(db) {
    // 分开查询，常规记录可以直接利用 timestamp 索引，只有旧记录需要按 JSON 时间排序。
    const boundary = (order, legacy) => `
        SELECT id FROM files
        WHERE timestamp IS ${legacy ? '' : 'NOT'} NULL AND ${FILE_WHERE}
        ORDER BY ${legacy ? FILE_TIMESTAMP : 'timestamp'} ${order} LIMIT 1
    `;
    const { results } = await db.prepare(`
        SELECT id, metadata, ${FILE_TIMESTAMP} AS uploaded FROM files WHERE id IN (
            (${boundary('ASC', false)}), (${boundary('DESC', false)}),
            (${boundary('ASC', true)}), (${boundary('DESC', true)})
        ) ORDER BY uploaded DESC, id
    `).all();
    return results.map(({ id, metadata, uploaded }) => ({
        id, metadata: { ...stripSensitiveMetadata(JSON.parse(metadata)), TimeStamp: uploaded },
    }));
}

export async function getNativeFileInfo(context, options = {}) {
    const db = getDatabase(context.env).db;
    const [bounds, directoryStats] = await Promise.all([getTimeBounds(db), directoryCounts(db)]);
    const trend = createUploadTrendAccumulator(bounds, options);
    const channelStats = Object.create(null);
    const typeStats = Object.create(null);
    let totalFiles = 0;

    if (bounds.length) {
        const offset = trend.timezoneOffset * 60000;
        const start = trend.startDay * DAY_MS + offset;
        const end = (trend.endDay + 1) * DAY_MS + offset;
        // 用户选择的日期只限制趋势图。区间外的记录归入 NULL 组，仍计入全局统计。
        const { results } = await db.prepare(`
            SELECT kind, name, type, bucket, COUNT(*) AS count FROM (
                SELECT ${FILE_CHANNEL} AS kind, ${FILE_CHANNEL_NAME} AS name,
                       CASE WHEN ${FILE_LIST_TYPE} <> 'White' AND ${FILE_LABEL} = 'adult'
                            THEN 'Block' ELSE ${FILE_LIST_TYPE} END AS type,
                       CASE WHEN ${FILE_TIMESTAMP} >= ? AND ${FILE_TIMESTAMP} < ?
                            THEN CAST((${FILE_TIMESTAMP} - ?) / ? AS INTEGER) END AS bucket
                FROM files WHERE ${FILE_WHERE} LIMIT -1
            ) GROUP BY kind, name, type, bucket
        `).bind(start, end, start, trend.bucketSizeDays * DAY_MS).all();
        for (const row of results) {
            const channel = normalizeChannel(row.kind);
            totalFiles += row.count;
            incrementStat(channelStats, channel, row.count);
            incrementStat(typeStats, row.type || 'None', row.count);
            if (row.bucket !== null) addUploadBucket(trend, channel, row.name, row.bucket, row.count);
        }
    }

    return {
        success: true,
        totalFiles,
        lastUpdated: Date.now(),
        channelStats,
        directoryStats,
        typeStats,
        uploadTrend: finalizeUploadTrend(trend),
        oldestFile: bounds[bounds.length - 1],
        newestFile: bounds[0],
    };
}

export async function getNativeFileMeta(context, channels) {
    // 上传时按 channel 列走索引。旧记录可能只有 JSON 中的渠道名，需一并计入。
    const channelFilter = channels
        ? `AND (channel IN (${channels.map(() => '?').join(',')}) OR channel IS NULL)`
        : '';
    const query = getDatabase(context.env).db.prepare(`
        SELECT kind, name, COUNT(*) AS fileCount, SUM(size) AS usedMB FROM (
            SELECT ${FILE_CHANNEL} AS kind, ${FILE_CHANNEL_NAME} AS name,
                   CAST(coalesce(file_size, json_extract(metadata, '$.FileSize'), 0) AS REAL) AS size
            FROM files WHERE ${FILE_WHERE} ${channelFilter} LIMIT -1
        ) GROUP BY kind, name
    `);
    const { results } = await (channels ? query.bind(...channels) : query).all();
    const channelStats = Object.create(null);
    let totalCount = 0;
    let totalSizeMB = 0;
    for (const { kind, name, fileCount, usedMB } of results) {
        if (channels && !channels.includes(kind)) continue;
        totalCount += fileCount;
        totalSizeMB += usedMB;
        if (kind && name) channelStats[`${kind}:${name}`] = { fileCount, usedMB };
    }
    return {
        success: true, totalCount, totalSizeMB: Math.round(totalSizeMB * 100) / 100,
        lastUpdated: Date.now(), channelStats,
    };
}
