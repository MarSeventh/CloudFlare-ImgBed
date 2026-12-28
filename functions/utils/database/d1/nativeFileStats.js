import { stripSensitiveMetadata } from '../../metadata/metadataSecurity.js';
import { getDirectoryRows, hasFileSummaries } from './fileSummaries.js';
import {
    FILE_WHERE, FILE_TIMESTAMP, FILE_DIRECTORY, FILE_CHANNEL, FILE_CHANNEL_NAME,
    FILE_LIST_TYPE, FILE_LABEL, directoryOf,
} from './nativeFileFields.js';
import {
    DAY_MS, incrementStat, normalizeChannel, parseTrendDate, createUploadTrendAccumulator,
    addUploadBucket, finalizeUploadTrend,
} from '../uploadTrend.js';

// LIMIT -1 保留子查询边界，SQLite 分组时只需排序选出的列，避免拷贝整条 metadata。
async function scanDirectories(db) {
    // 只有缺少目录字段的旧记录才需要传回文件名来推算路径。
    const { results } = await db.prepare(`
        SELECT directory, id, COUNT(*) AS count FROM (
            SELECT ${FILE_DIRECTORY} AS directory,
                   CASE WHEN ${FILE_DIRECTORY} = '' AND instr(id, '/') > 0 THEN id END AS id
            FROM files WHERE ${FILE_WHERE} LIMIT -1
        ) GROUP BY directory, id
    `).all();
    return results;
}

async function directoryCounts(db) {
    const rows = await getDirectoryRows(db, '', { includeLatest: false }) ?? await scanDirectories(db);
    const counts = Object.create(null);
    for (const row of rows) {
        incrementStat(counts, directoryOf(row) || '/', row.count);
    }
    return counts;
}

export async function getNativeDirectories(db) {
    const counts = await directoryCounts(db);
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

// 未迁移的数据库或非整 15 分钟时区需要按文件原始时间计算。只查趋势时按时间索引
// 缩小范围，保留 timestamp 为 NULL 的旧记录，随后按 metadata 中的时间分组。
function activitySource(summarized, trendOnly) {
    if (summarized) {
        return `SELECT kind, name, ${trendOnly ? 'NULL AS type' : 'type'}, slot, count
                FROM file_activity ${trendOnly ? 'WHERE slot >= ? AND slot < ?' : ''}`;
    }
    const type = trendOnly ? 'NULL' : `CASE WHEN ${FILE_LIST_TYPE} <> 'White' AND ${FILE_LABEL} = 'adult'
                                           THEN 'Block' ELSE ${FILE_LIST_TYPE} END`;
    return `SELECT ${FILE_CHANNEL} AS kind, ${FILE_CHANNEL_NAME} AS name, ${type} AS type,
                   ${FILE_TIMESTAMP} AS slot, 1 AS count
            FROM files WHERE ${FILE_WHERE}
            ${trendOnly ? 'AND ((timestamp >= ? AND timestamp < ?) OR timestamp IS NULL)' : ''} LIMIT -1`;
}

async function getActivity(db, trend, trendOnly) {
    const offset = trend.timezoneOffset * 60000;
    const start = trend.startDay * DAY_MS + offset;
    const end = (trend.endDay + 1) * DAY_MS + offset;
    const summarized = trend.timezoneOffset % 15 === 0 && await hasFileSummaries(db);
    const params = [start, end, start, trend.bucketSizeDays * DAY_MS];
    if (trendOnly) params.push(start, end);
    // 首次打开时保留区间外的记录用于全局统计，日期切换则只读取所选时间段。
    const { results } = await db.prepare(`
        SELECT kind, name, type, SUM(count) AS count,
               CASE WHEN slot >= ? AND slot < ? THEN CAST((slot - ?) / ? AS INTEGER) END AS bucket
        FROM (${activitySource(summarized, trendOnly)})
        GROUP BY kind, name, type, bucket
    `).bind(...params).all();
    return results;
}

export async function getNativeFileInfo(db, options = {}) {
    const { trendOnly } = options;
    const hasRange = trendOnly && parseTrendDate(options.startDate) !== null && parseTrendDate(options.endDate) !== null;
    const [bounds, directoryStats] = await Promise.all([
        hasRange ? [] : getTimeBounds(db),
        trendOnly ? null : directoryCounts(db),
    ]);
    const trend = createUploadTrendAccumulator(bounds, options);
    const channelStats = Object.create(null);
    const typeStats = Object.create(null);
    let totalFiles = 0;

    if (trend.enabled) {
        for (const row of await getActivity(db, trend, trendOnly)) {
            const channel = normalizeChannel(row.kind);
            if (row.bucket !== null) addUploadBucket(trend, channel, row.name, row.bucket, row.count);
            if (trendOnly) continue;
            totalFiles += row.count;
            incrementStat(channelStats, channel, row.count);
            incrementStat(typeStats, row.type || 'None', row.count);
        }
    }
    if (trendOnly) return { success: true, uploadTrend: finalizeUploadTrend(trend) };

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

export async function getNativeFileMeta(db, channels) {
    const filter = channels && `IN (${channels.map(() => '?').join(',')})`;
    // 旧表可能只在 metadata 中记录了渠道，需一并计入。
    const query = db.prepare(await hasFileSummaries(db) ? `
        SELECT kind, name, count AS fileCount, usedMB
        FROM file_usage ${filter ? `WHERE kind ${filter}` : ''}
    ` : `
        SELECT kind, name, COUNT(*) AS fileCount, SUM(size) AS usedMB FROM (
            SELECT ${FILE_CHANNEL} AS kind, ${FILE_CHANNEL_NAME} AS name,
                   coalesce(CAST(json_extract(metadata, '$.FileSizeBytes') AS REAL) / 1048576,
                            CAST(coalesce(file_size, json_extract(metadata, '$.FileSize'), 0) AS REAL)) AS size
            FROM files WHERE ${FILE_WHERE} ${filter ? `AND (channel ${filter} OR channel IS NULL)` : ''} LIMIT -1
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
