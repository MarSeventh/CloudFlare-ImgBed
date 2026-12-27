import { createFileFilter, queryIndexFiles, FILE_PROJECTIONS } from '../queryIndexFiles.js';
import {
    FILE_WHERE, FILE_TIMESTAMP, FILE_DIRECTORY, FILE_CHANNEL, FILE_CHANNEL_NAME, FILE_LABEL, FILE_LIST_TYPE
} from './nativeFileFields.js';

const PAGE_SIZE = 1000;
const PROJECTION_PAGE_SIZE = 2000;
const FILE_PATH = `coalesce(nullif(${FILE_DIRECTORY}, ''), id)`;
const BLOCKED = `(${FILE_LIST_TYPE} = 'Block' OR (${FILE_LABEL} = 'adult' AND ${FILE_LIST_TYPE} <> 'White'))`;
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

    const names = values(options.channelName);
    if (names.length) {
        const simple = names.filter(name => !name.includes(':'));
        const qualified = names.filter(name => name.includes(':')).map(name => name.split(':', 2).join(':'));
        const matches = [];
        if (!simple.length) {
            // 渠道类型可以直接使用 files.channel 索引，保留未拆分字段的旧记录。
            const kinds = [...new Set(qualified.map(value => value.split(':', 1)[0]))];
            clauses.push(`(${oneOf('channel', kinds)} OR channel IS NULL)`);
        }
        if (simple.length) matches.push(oneOf(FILE_CHANNEL_NAME, simple));
        if (qualified.length) matches.push(oneOf(`${FILE_CHANNEL} || ':' || ${FILE_CHANNEL_NAME}`, qualified));
        clauses.push(`(${matches.join(' OR ')})`);
    }

    const lists = values(options.listType);
    if (lists.length) clauses.push(oneOf(`coalesce(nullif(${FILE_LIST_TYPE}, ''), 'None')`, lists));

    const access = values(options.accessStatus);
    if (access.length) {
        const normal = access.includes('normal');
        const blocked = access.includes('blocked');
        if (!normal && !blocked) clauses.push('0');
        else if (!blocked) clauses.push(`NOT ${BLOCKED}`);
        else if (!normal) clauses.push(BLOCKED);
    }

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
    return { clauses, params };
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
    return { clauses: [...query.clauses, '(' + paths.join(' OR ') + ')'], params };
}

// LIMIT -1 让 SQLite 逐行传递路径和时间，避免物化所有匹配记录或对整段 metadata 排序。
export async function summarize(db, query, prefix, withDirectoryCounts) {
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

export async function fetchFiles(db, query, timestamp, offset, count, projection) {
    const fields = FILE_PROJECTIONS.get(projection);
    const pageSize = fields ? PROJECTION_PAGE_SIZE : PAGE_SIZE;
    const files = [];
    let cursor;
    while (files.length < count) {
        const limit = Math.min(pageSize, count - files.length);
        const clauses = [...query.clauses];
        const params = [...query.params];
        // 不限定数量的 API 按时间和文件 ID 续取，避免多个同毫秒上传的文件跳页。
        if (cursor) {
            clauses.push(`${timestamp} <= ? AND (${timestamp} < ? OR id > ?)`);
            params.push(cursor.uploaded, cursor.uploaded, cursor.id);
        }
        const { results } = await db.prepare(`
            SELECT id, ${metadataColumn(fields)} AS metadata, ${timestamp} AS uploaded FROM files
            WHERE ${clauses.join(' AND ')}
            ORDER BY uploaded DESC, id LIMIT ? OFFSET ?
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

export async function readNativeFiles(db, options = {}) {
    const { directory = '', start = 0, count = 50, includeSubdirFiles = false } = options;
    const prefix = !directory || directory.endsWith('/') ? directory : directory + '/';
    const text = [options.search, ...values(options.includeTags), ...values(options.excludeTags)].join('');
    if (needsUnicodeMatching(text)) return queryUnicode(db, options, prefix);
    const base = filters(options);
    const tree = subtree(base, directory, prefix);
    const indexLastUpdated = Date.now();
    if (options.countOnly) {
        const row = await db.prepare(`SELECT count(*) AS total FROM files WHERE ${tree.clauses.join(' AND ')}`)
            .bind(...tree.params).first();
        return { success: true, totalCount: row.total, indexLastUpdated };
    }

    const { totalCount, directFileCount, directories, directoryCounts, legacy } = await summarize(db, tree, prefix, options.withDirectoryCounts);
    const query = includeSubdirFiles ? tree : directFiles(legacy ? tree : base, prefix, legacy);
    const available = includeSubdirFiles ? totalCount : directFileCount;
    const offset = count === -1 ? 0 : Math.max(0, start);
    const limit = count === -1 ? available : Math.min(available - offset, Math.max(1, count));
    const files = await fetchFiles(db, query, legacy ? FILE_TIMESTAMP : 'timestamp', offset, limit, options.projection);
    return {
        success: true, files, directories, directoryCounts, totalCount, directFileCount, directFolderCount: directories.length,
        returnedCount: files.length, indexLastUpdated, isIndexedResponse: true
    };
}

export async function listNativeUploadIPs(db, start, count) {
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

export async function listNativeFilesByIP(db, ip, start, count) {
    // 单独查询旧记录，让正常数据可以使用 upload_ip 索引。
    const query = {
        clauses: [FILE_WHERE, "(upload_ip = ? OR (upload_ip IS NULL AND json_extract(metadata, '$.UploadIP') = ?))"],
        params: [ip, ip]
    };
    const { total } = await db.prepare(`SELECT count(*) AS total FROM files WHERE ${query.clauses.join(' AND ')}`)
        .bind(...query.params).first();
    const files = await fetchFiles(db, query, FILE_TIMESTAMP, start, Math.min(count, total - start));
    return { files, total };
}
