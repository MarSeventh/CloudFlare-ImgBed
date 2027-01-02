import { createFileFilter, queryIndexFiles, FILE_PROJECTIONS } from '../queryIndexFiles.js';
import { DIRECTORY_SCOPES, getDirectoryRows, hasFileSummaries, LEGACY_FILE_WHERE } from './fileSummaries.js';
import {
    FILE_WHERE, FILE_TIMESTAMP, FILE_DIRECTORY, FILE_CHANNEL, FILE_CHANNEL_NAME, FILE_LABEL, FILE_LIST_TYPE
} from './nativeFileFields.js';

const PAGE_SIZE = 1000;
const PROJECTION_PAGE_SIZE = 2000;
const FILE_PATH = `coalesce(nullif(${FILE_DIRECTORY}, ''), id)`;
const FILE_TYPE = "lower(ltrim(coalesce(file_type, json_extract(metadata, '$.FileType')), char(9,10,11,12,13,32)))";

function values(value) {
    return Array.isArray(value) ? value : value ? [value] : [];
}

// 用户传入的筛选值始终通过 bind 绑定。多选项用一个 JSON 参数，避免触及 D1 的参数数量上限。
export function filters(options) {
    const clauses = [FILE_WHERE];
    const params = [];
    function oneOf(field, choices) {
        if (choices.length === 1) {
            params.push(choices[0]);
            return `${field} = ?`;
        }
        params.push(JSON.stringify(choices));
        return `${field} IN (SELECT value FROM json_each(?))`;
    }

    const channels = values(options.channel);
    if (channels.length) clauses.push(oneOf(`lower(${FILE_CHANNEL})`, channels.map(ch => ch.toLowerCase())));

    const lists = values(options.listType);
    if (lists.length) clauses.push(oneOf(`coalesce(nullif(${FILE_LIST_TYPE}, ''), 'None')`, lists));

    const labels = values(options.label);
    if (labels.length) {
        const allowed = labels.filter(label => label === 'teen' || label === 'adult');
        if (labels.includes('normal')) allowed.push('', 'None', 'everyone');
        clauses.push(oneOf(FILE_LABEL, allowed));
    }

    const types = values(options.fileType);
    if (types.length) {
        const category = `CASE
            WHEN ${FILE_TYPE} GLOB 'image/*' THEN 'image'
            WHEN ${FILE_TYPE} GLOB 'video/*' THEN 'video'
            WHEN ${FILE_TYPE} GLOB 'audio/*' THEN 'audio'
            ELSE 'other' END`;
        clauses.push(oneOf(category, types));
    }

    const include = [...new Set(values(options.includeTags).map(tag => tag.toLowerCase()))];
    const exclude = values(options.excludeTags).map(tag => tag.toLowerCase());
    if (include.length === 1) {
        clauses.push(`EXISTS (SELECT 1 FROM json_each(files.metadata, '$.Tags')
            WHERE ${oneOf('lower(value)', include)})`);
    } else if (include.length > 1) {
        clauses.push(`(SELECT count(DISTINCT lower(value)) FROM json_each(files.metadata, '$.Tags')
            WHERE ${oneOf('lower(value)', include)}) = ?`);
        params.push(include.length);
    }
    if (exclude.length) {
        clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(files.metadata, '$.Tags')
            WHERE ${oneOf('lower(value)', exclude)})`);
    }
    if (options.search) {
        const keyword = options.search.toLowerCase();
        clauses.push(`(instr(lower(id), ?) OR instr(lower(coalesce(file_name, json_extract(metadata, '$.FileName'))), ?))`);
        params.push(keyword, keyword);
    }
    // 先判断是否存在其他过滤条件，组合筛选仍按完整条件实时聚合。
    const canSummarize = clauses.length === 1;
    const access = values(options.accessStatus);
    let scope = DIRECTORY_SCOPES.all;
    if (access.length) {
        const normal = access.includes('normal');
        const blocked = access.includes('blocked');
        if (!normal && !blocked) return { clauses: [...clauses, '0'], params, scope: null };
        if (!blocked) scope = DIRECTORY_SCOPES.normal;
        if (!normal) scope = DIRECTORY_SCOPES.blocked;
        if (scope.predicate) clauses.push(scope.predicate);
    }
    const names = values(options.channelName);
    if (!names.length) return { clauses, params, scope: canSummarize ? scope : null };

    if (names.length === 1 && names[0].includes(':')) {
        const [kind, name] = names[0].split(':', 2);
        // 分别匹配联合索引的前两列，后两列直接提供分页顺序。
        const usageKey = clauses.length === 1 && kind && name ? { kind, name } : null;
        clauses.push(`${FILE_CHANNEL} = ?`, `${FILE_CHANNEL_NAME} = ?`);
        params.push(kind, name);
        return { clauses, params, scope: null, usageKey };
    }

    const simple = names.filter(name => !name.includes(':'));
    const qualified = names.filter(name => name.includes(':')).map(name => name.split(':', 2).join(':'));
    const matches = [];
    if (!simple.length) {
        const kinds = [...new Set(qualified.map(value => value.split(':', 1)[0]))];
        clauses.push(oneOf(FILE_CHANNEL, kinds));
    }
    if (simple.length) matches.push(oneOf(FILE_CHANNEL_NAME, simple));
    if (qualified.length) matches.push(oneOf(`${FILE_CHANNEL} || ':' || ${FILE_CHANNEL_NAME}`, qualified));
    clauses.push(`(${matches.join(' OR ')})`);
    return { clauses, params, scope: null };
}

export function subtree(query, directory, prefix) {
    if (!prefix) return query;
    // 目录前缀以 / 结尾，0 是 / 的下一个字符。范围查询不把 % 和 _ 当通配符，也不受 LIKE 长度限制。
    const upper = prefix.slice(0, -1) + '0';
    // 已带尾斜杠的目录包含在范围内，再查一次等值会让 SQLite 重读整个目录。
    const paths = ['(directory >= ? AND directory < ?)'];
    const params = [...query.params, prefix, upper];
    if (directory !== prefix) {
        paths.push('directory = ?');
        params.push(directory);
    }
    // 未拆分目录字段的记录按主键范围查找，避免打开小目录时扫描全部根目录文件。
    paths.push("(id >= ? AND id < ? AND coalesce(directory, '') = '' AND timestamp IS NOT NULL)");
    paths.push(`(timestamp IS NULL AND ((${FILE_PATH} >= ? AND ${FILE_PATH} < ?) OR ${FILE_DIRECTORY} = ?))`);
    params.push(prefix, upper, prefix, upper, directory);
    return { ...query, clauses: [...query.clauses, '(' + paths.join(' OR ') + ')'], params };
}

export async function summarize(db, query, prefix, withDirectoryCounts, countOnly = false) {
    if (query.scope) {
        const rows = await getDirectoryRows(db, prefix, { scope: query.scope, includeLatest: !countOnly });
        if (rows) {
            if (countOnly) return { totalCount: rows.reduce((sum, row) => sum + row.count, 0) };
            return summarizeDirectories(rows, prefix, withDirectoryCounts);
        }
    }
    if (countOnly) {
        // file_usage 只统计全库的渠道用量。限定目录或叠加其他筛选时要按实际条件计数。
        if (!prefix && query.usageKey && await hasFileSummaries(db)) {
            const { kind, name } = query.usageKey;
            const row = await db.prepare('SELECT count FROM file_usage WHERE kind = ? AND name = ?')
                .bind(kind, name).first();
            return { totalCount: row?.count ?? 0 };
        }
        return db.prepare(`SELECT count(*) AS totalCount FROM files WHERE ${query.clauses.join(' AND ')}`)
            .bind(...query.params).first();
    }
    // LIMIT -1 让 SQLite 逐行传递路径和时间，避免物化所有匹配记录或对整段 metadata 排序。
    const { results } = await db.prepare(`
        WITH matches AS (
            SELECT id, timestamp, directory, ${FILE_TIMESTAMP} AS uploaded, ${FILE_DIRECTORY} AS folder
            FROM files WHERE ${query.clauses.join(' AND ')} LIMIT -1
        )
        SELECT CASE
                WHEN instr(relative, '/') > 0 THEN substr(relative, 1, instr(relative, '/') - 1)
                WHEN folder = '' OR folder = ? THEN ''
            END AS child,
            count(*) AS count,
            max(timestamp IS NULL OR directory = '' OR (directory IS NULL AND instr(id, '/') > 0)) AS legacy
        FROM (
            SELECT *, substr(coalesce(nullif(folder, ''), id), length(?) + 1) AS relative FROM matches
        )
        GROUP BY child ORDER BY max(uploaded) DESC, min(id)
    `).bind(...query.params, prefix, prefix).all();
    return parseSummary(results, prefix, withDirectoryCounts);
}

// SQLite 的 UTF-8 BINARY 排序按码点比较。直接比较 JS 字符串会把部分 emoji 排在全角字符之前。
function comparePaths(left, right) {
    const length = Math.min(left.length, right.length);
    for (let i = 0; i < length; i++) {
        const difference = left.codePointAt(i) - right.codePointAt(i);
        if (difference) return difference;
    }
    return left.length - right.length;
}

// 可使用汇总时只合并目录行，子目录按最近上传时间展示，保持与实时查询相同的序列。
function summarizeDirectories(rows, prefix, withDirectoryCounts) {
    const groups = new Map();
    for (const row of rows) {
        const end = row.directory.indexOf('/', prefix.length);
        const child = row.directory === prefix ? '' : end < 0 ? null : row.directory.slice(prefix.length, end);
        const group = groups.get(child) || { child, count: 0, latest: 0 };
        group.count += row.count;
        group.latest = Math.max(group.latest, row.latest);
        if (row.legacy) group.legacy = true;
        groups.set(child, group);
    }
    const sorted = [...groups.values()].sort((a, b) => {
        if (a.latest !== b.latest) return b.latest - a.latest;
        // 相同时间按文件路径比较，斜杠会影响 a-b/ 与 a/ 的相对顺序。
        return comparePaths(a.child + '/', b.child + '/');
    });
    return parseSummary(sorted, prefix, withDirectoryCounts);
}

function parseSummary(results, prefix, withDirectoryCounts) {
    let totalCount = 0;
    let directFileCount = 0;
    let legacy = false;
    const directories = [];
    const counts = withDirectoryCounts ? new Map() : null;
    for (const row of results) {
        totalCount += row.count;
        if (row.child === '') directFileCount = row.count;
        else if (row.child) {
            const child = prefix + row.child;
            directories.push(child);
            counts?.set(child, row.count);
        }
        if (row.legacy) legacy = true;
    }
    const directoryCounts = counts ? Object.fromEntries(counts) : undefined;
    return { totalCount, directFileCount, directories, directoryCounts, legacy };
}

export function directFiles(query, prefix, legacy) {
    const { clauses, params } = query;
    if (legacy) {
        clauses.push(`(CASE WHEN ${FILE_DIRECTORY} = '' THEN instr(substr(id, length(?) + 1), '/') = 0
            ELSE ${FILE_DIRECTORY} = ? END)`);
        params.push(prefix, prefix);
    } else if (prefix) {
        clauses.push('directory = ?');
        params.push(prefix);
    } else {
        clauses.push('directory IS NULL');
    }
    return query;
}

function metadataColumn(fields) {
    if (!fields) return 'metadata';
    return `json_object(${fields.map(key => `'${key}', json_extract(metadata, '$.${key}')`).join(', ')})`;
}

function parseFile(row, fields) {
    const metadata = JSON.parse(row.metadata);
    if (fields) {
        for (const key of fields) {
            if (metadata[key] === null) delete metadata[key];
        }
    }
    return { id: row.id, metadata };
}

export async function fetchFiles(db, query, timestamp, offset, count, projection, from) {
    const fields = FILE_PROJECTIONS.get(projection);
    const pageSize = fields ? PROJECTION_PAGE_SIZE : PAGE_SIZE;
    const files = [];
    // 升序时同时反转时间和 id，SQLite 能沿同一索引逆向读取。
    const order = query.ascending ? 'uploaded ASC, id DESC' : 'uploaded DESC, id';
    const indexedLegacy = query.legacy && await hasFileSummaries(db);
    let cursor = from;
    if (cursor) offset = 0;
    while (files.length < count) {
        const limit = Math.min(pageSize, count - files.length);
        const params = [];
        function select(source, time) {
            const clauses = [...source.clauses];
            params.push(...source.params);
            // 客户端游标包含上一页末行用于校验。内部续取时跳过已返回的行。
            if (cursor) {
                const includeBoundary = cursor === from ? '=' : '';
                clauses.push(query.ascending
                    ? `${time} >= ? AND (${time} > ? OR id <${includeBoundary} ?)`
                    : `${time} <= ? AND (${time} < ? OR id >${includeBoundary} ?)`);
                params.push(cursor.uploaded, cursor.uploaded, cursor.id);
            }
            const index = indexedLegacy && source === query.legacy ? 'INDEXED BY idx_files_legacy' : '';
            return `SELECT id, ${metadataColumn(fields)} AS metadata, ${time} AS uploaded FROM files ${index}
                WHERE ${clauses.join(' AND ')}`;
        }
        // 两个分支互斥，SQLite 可按时间归并，只有旧记录需要计算 JSON 时间并排序。
        let sql = select(query, timestamp);
        if (query.legacy) sql += ' UNION ALL ' + select(query.legacy, FILE_TIMESTAMP);
        const { results } = await db.prepare(`
            ${sql}
            ORDER BY ${order} LIMIT ? OFFSET ?
        `).bind(...params, limit, offset).all();
        for (const row of results) files.push(parseFile(row, fields));
        if (results.length < limit) break;
        cursor = results[results.length - 1];
        offset = 0;
    }
    return files;
}

// SQLite 的 lower() 只处理 ASCII 字母。需要 Unicode 大小写匹配时，先按其他条件
// 筛选，只取比较和排序所需的列，再为本页结果读取完整元数据。
export async function queryUnicode(db, options, prefix, publicQuery) {
    const { search, includeTags = [], excludeTags = [], ...other } = options;
    const tree = publicQuery || subtree(filters(other), options.directory, prefix);
    const fields = ['id', `${FILE_TIMESTAMP} AS uploaded`, `${FILE_DIRECTORY} AS folder`];
    if (search && !publicQuery) fields.push("coalesce(file_name, json_extract(metadata, '$.FileName')) AS name");
    if (includeTags.length || excludeTags.length) fields.push("json_extract(metadata, '$.Tags') AS tags");
    const matches = createFileFilter({ search, includeTags, excludeTags });
    const candidates = [];
    let totalCount = 0;
    let cursor = '';
    while (true) {
        const { results } = await db.prepare(`
            SELECT ${fields.join(', ')} FROM files
            WHERE ${tree.clauses.join(' AND ')} AND id > ? ORDER BY id LIMIT ?
        `).bind(...tree.params, cursor, PROJECTION_PAGE_SIZE).all();
        for (const row of results) {
            const file = {
                id: row.id,
                metadata: {
                    TimeStamp: row.uploaded, Directory: row.folder, FileName: row.name,
                    Tags: row.tags ? JSON.parse(row.tags) : []
                }
            };
            if (!matches(file)) continue;
            totalCount++;
            if (!options.countOnly) candidates.push(file);
        }
        if (results.length < PROJECTION_PAGE_SIZE) break;
        cursor = results.at(-1).id;
    }
    if (options.countOnly) return { success: true, totalCount, indexLastUpdated: Date.now() };
    candidates.sort((a, b) => b.metadata.TimeStamp - a.metadata.TimeStamp);
    const result = publicQuery ? {
        totalCount, files: candidates.slice(options.start, options.start + options.count)
    } : queryIndexFiles(candidates, {
        directory: options.directory, includeSubdirFiles: options.includeSubdirFiles, withDirectoryCounts: options.withDirectoryCounts,
        filesOnly: options.filesOnly,
        start: options.start, count: options.count
    });
    const projection = FILE_PROJECTIONS.get(options.projection);
    const ids = result.files.map(file => file.id);
    result.files = [];
    for (let start = 0; start < ids.length; start += PAGE_SIZE) {
        const { results } = await db.prepare(`
            SELECT files.id, ${metadataColumn(projection)} AS metadata FROM json_each(?) AS page
            JOIN files ON files.id = page.value ORDER BY page.key
        `).bind(JSON.stringify(ids.slice(start, start + PAGE_SIZE))).all();
        for (const row of results) result.files.push(parseFile(row, projection));
    }
    result.returnedCount = result.files.length;
    return result;
}

export function needsUnicodeMatching(text) {
    const nonAscii = text.replace(/[\x00-\x7f]/g, '');
    return nonAscii.toLowerCase() !== nonAscii.toUpperCase();
}

export function pageQuery(base, tree, prefix, recursive, legacy) {
    const query = { clauses: [...base.clauses], params: [...base.params] };
    if (!recursive) {
        directFiles(query, prefix, false);
    } else if (prefix) {
        query.clauses.push('directory >= ? AND directory < ?');
        query.params.push(prefix, prefix.slice(0, -1) + '0');
    }
    if (legacy) {
        // 根目录的 directory 为 NULL，直接取反会把这类正常文件一起排除。
        query.clauses.push(`(${LEGACY_FILE_WHERE}) IS NOT TRUE`);
        const old = { clauses: [...tree.clauses, `(${LEGACY_FILE_WHERE})`], params: [...tree.params] };
        query.legacy = recursive ? old : directFiles(old, prefix, true);
    }
    return query;
}

export async function readNativeFiles(db, options = {}) {
    const { directory = '', start = 0, count = 50, includeSubdirFiles = false } = options;
    const prefix = !directory || directory.endsWith('/') ? directory : directory + '/';
    const text = [options.search, ...values(options.includeTags), ...values(options.excludeTags)].join('');
    if (needsUnicodeMatching(text)) return queryUnicode(db, options, prefix);
    const base = filters(options);
    const tree = subtree(base, directory, prefix);
    const indexLastUpdated = Date.now();
    const flatPage = includeSubdirFiles && options.includeDirectories === false && !options.withDirectoryCounts
        && !options.countOnly && start === 0 && count > 0;
    if (options.filesOnly || flatPage) {
        // 展开结果和续页都不需要目录统计。旧记录通过部分索引参与排序。
        const query = pageQuery(base, tree, prefix, includeSubdirFiles, true);
        const limit = options.filesOnly ? count : count + 1;
        const files = await fetchFiles(db, query, 'timestamp', Math.max(0, start), limit, options.projection, options.from);
        const page = { success: true, files, indexLastUpdated, isIndexedResponse: true };
        if (!options.filesOnly) {
            // 多取一条判断是否还有下一页。首屏已包含全部结果时无需再次扫描。
            if (files.length > count) {
                files.pop();
                const summary = await summarize(db, tree, prefix, false, true);
                page.totalCount = summary.totalCount;
            } else {
                page.totalCount = files.length;
            }
        }
        return { ...page, returnedCount: files.length };
    }
    const summary = await summarize(db, tree, prefix, options.withDirectoryCounts, options.countOnly);
    if (options.countOnly) return { success: true, totalCount: summary.totalCount, indexLastUpdated };
    const { totalCount, directFileCount, directories, directoryCounts, legacy } = summary;
    const query = pageQuery(base, tree, prefix, includeSubdirFiles, legacy);
    const available = includeSubdirFiles ? totalCount : directFileCount;
    const offset = count === -1 ? 0 : Math.max(0, start);
    const limit = count === -1 ? available : Math.min(available - offset, Math.max(1, count));
    const files = await fetchFiles(db, query, 'timestamp', offset, limit, options.projection);
    return {
        success: true, files, directories, directoryCounts, totalCount, directFileCount, directFolderCount: directories.length,
        returnedCount: files.length, indexLastUpdated, isIndexedResponse: true
    };
}

export async function listNativeUploadIPs(db, start, count) {
    if (await hasFileSummaries(db)) {
        // 旧库回填期间沿用按 IP 查最新文件的排序。补齐后先按排名分页，只为本页读取归属地。
        const pending = await db.prepare('SELECT 1 FROM file_ips WHERE latest_id IS NULL LIMIT 1').first();
        const ranking = pending ? `(
            SELECT i.ip, i.count, f.uploaded AS latest_time, f.id AS latest_id
            FROM file_ips i JOIN file_ip_uploads f ON f.id = coalesce(i.latest_id, (
                SELECT id FROM file_ip_uploads WHERE ip = +i.ip ORDER BY uploaded DESC, id LIMIT 1
            ))
        )` : 'file_ips';
        const { results } = await db.prepare(`
            SELECT ip, count, coalesce(nullif((
                SELECT coalesce(upload_address, json_extract(metadata, '$.UploadAddress'))
                FROM files WHERE id = ranked.latest_id
            ), ''), '未知') AS address
            FROM ${ranking} ranked
            ORDER BY count DESC, latest_time DESC, latest_id LIMIT ? OFFSET ?
        `).bind(count, start).all();
        return results;
    }
    // 同一 IP 的地址采用最近一次上传的记录，上传数量相同时优先展示近期活跃的 IP。
    const { results } = await db.prepare(`
        WITH uploads AS MATERIALIZED (
            SELECT id, ${FILE_TIMESTAMP} AS uploaded,
                coalesce(upload_ip, json_extract(metadata, '$.UploadIP')) AS ip,
                coalesce(upload_address, json_extract(metadata, '$.UploadAddress')) AS address
            FROM files WHERE ${FILE_WHERE}
        ), ranked AS (
            SELECT *, count(*) OVER by_ip AS count, row_number() OVER by_ip AS rank
            FROM uploads WHERE ip <> ''
            WINDOW by_ip AS (PARTITION BY ip ORDER BY uploaded DESC, id
                ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
        )
        SELECT ip, coalesce(nullif(address, ''), '未知') AS address, count FROM ranked
        WHERE rank = 1 ORDER BY count DESC, uploaded DESC, id LIMIT ? OFFSET ?
    `).bind(count, start).all();
    return results;
}

export async function listNativeFilesByIP(db, ip, start, count, order) {
    const query = { clauses: [FILE_WHERE], params: [ip], ascending: order === 'asc' };
    let total;
    if (ip && await hasFileSummaries(db)) {
        const row = await db.prepare('SELECT count FROM file_ips WHERE ip = ?').bind(ip).first();
        total = row?.count ?? 0;
        const field = "coalesce(upload_ip, json_extract(metadata, '$.UploadIP'))";
        query.clauses.push(`${field} <> '' AND ${field} = ?`);
    } else {
        // 单独查询旧记录，让正常数据可以使用 upload_ip 索引。
        query.clauses.push("(upload_ip = ? OR (upload_ip IS NULL AND json_extract(metadata, '$.UploadIP') = ?))");
        query.params.push(ip);
        const row = await db.prepare(`SELECT count(*) AS total FROM files WHERE ${query.clauses.join(' AND ')}`)
            .bind(...query.params).first();
        total = row.total;
    }
    const files = await fetchFiles(db, query, FILE_TIMESTAMP, start, Math.min(count, total - start));
    return { files, total };
}
