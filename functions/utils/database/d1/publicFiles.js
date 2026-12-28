import { FILE_TYPES_BY_EXTENSION, GENERIC_FILE_TYPES } from '../../mimeTypes.js';
import { publicExtensions, publicPageRange } from '../publicFiles.js';
import { filters, subtree, summarize, directFiles, pageQuery, fetchFiles, needsUnicodeMatching, queryUnicode } from './nativeFileQuery.js';

// 同长度的扩展名只比较一次后缀。候选值来自项目的格式表，用户输入不参与 SQL 拼接。
function suffixMatch(column, extensions, params) {
    const groups = new Map();
    for (const ext of extensions) {
        const length = ext.length + 1;
        if (!groups.has(length)) groups.set(length, []);
        groups.get(length).push('.' + ext);
    }
    const clauses = [];
    for (const [length, suffixes] of groups) {
        params.push(...suffixes);
        clauses.push(`lower(substr(${column}, -${length})) IN (${suffixes.map(() => '?').join(',')})`);
    }
    return '(' + clauses.join(' OR ') + ')';
}

// 连续翻页只复用目录统计。文件和访问状态始终按本次请求查询。
// SQLite 可用连接的变更标识判断是否需要重新统计，每个连接只保留最近一个目录。
const localSummaries = new WeakMap();

async function directorySummary(db, tree, { directory, cache, cacheKey }) {
    if (db.getChangeToken) {
        const token = await db.getChangeToken();
        const last = localSummaries.get(db);
        if (last?.directory === directory && last.token === token) return last.summary;
        const summary = await summarize(db, tree, directory);
        localSummaries.set(db, { directory, token, summary });
        return summary;
    }

    // D1 复用公开目录的缓存清理入口，只缓存目录与数量，不缓存文件或搜索词。
    const cached = await cache.match(cacheKey);
    if (cached?.headers.has('X-Directory-Summary')) return cached.json();
    const summary = await summarize(db, tree, directory);
    await cache.put(cacheKey, Response.json(summary, {
        headers: { 'Cache-Control': 'public, max-age=60', 'X-Directory-Summary': '1' }
    }));
    return summary;
}

export async function listPublicFiles(db, options) {
    const { directory, recursive, start, count, search, type } = options;
    const base = filters({ accessStatus: 'normal' });
    // 目录栏不随搜索词和文件类型改变。非递归翻页只计算当前目录里的文件。
    const summary = await directorySummary(db, subtree(base, directory, directory), options);
    const { directories, totalCount, directFileCount, legacy } = summary;
    const extensions = publicExtensions.get(type);
    if (extensions) {
        const matches = suffixMatch("'.' || id", extensions, base.params);
        base.clauses.push(type === 'other' ? 'NOT ' + matches : matches);
    }
    const unicode = needsUnicodeMatching(search);
    if (search && !unicode) {
        base.clauses.push('instr(lower(id), ?)');
        base.params.push(search);
    }

    const tree = subtree(base, directory, directory);
    const page = pageQuery(base, tree, directory, recursive, legacy);
    let fileCount = recursive ? totalCount : directFileCount;
    if (search || extensions) {
        const query = recursive ? tree : directFiles(legacy ? tree : base, directory, legacy);
        if (unicode) {
            const result = await queryUnicode(db, { search, start, count, projection: 'public' }, directory, query);
            return { directories, totalCount: result.totalCount, fileCount: result.totalCount, files: result.files, fromCache: false };
        }
        const row = await db.prepare(`SELECT count(*) AS total FROM files WHERE ${query.clauses.join(' AND ')}`)
            .bind(...query.params).first();
        fileCount = row.total;
    }
    const { offset, limit } = publicPageRange(fileCount, start, count);
    const files = await fetchFiles(db, page, 'timestamp', offset, limit, 'public');
    return { files, directories, totalCount: search || type ? fileCount : totalCount, fileCount, fromCache: false };
}

// content 按 MIME 子串匹配。只有缺失或通用 MIME 允许按扩展名推断。
function filterContent(query, content) {
    if (content.includes('')) return;
    const { clauses, params } = query;
    const mime = "lower(trim(coalesce(file_type, json_extract(metadata, '$.FileType'), ''), char(9,10,11,12,13,32)))";
    const type = `rtrim(substr(${mime}, 1, instr(${mime} || ';', ';') - 1), char(9,10,11,12,13,32))`;
    let matches = content.length === 1 ? `instr(${type}, ?)`
        : `EXISTS (SELECT 1 FROM json_each(?) WHERE instr(${type}, value))`;
    params.push(content.length === 1 ? content[0] : JSON.stringify(content));
    const extensions = [];
    for (const [ext, inferred] of FILE_TYPES_BY_EXTENSION) {
        if (content.some(word => inferred.includes(word))) extensions.push(ext);
    }
    if (extensions.length) {
        params.push(JSON.stringify([...GENERIC_FILE_TYPES]));
        const suffix = suffixMatch('rtrim(id)', extensions, params);
        matches += ` OR (${type} IN (SELECT value FROM json_each(?)) AND ${suffix})`;
    }
    clauses.push('(' + matches + ')');
}

function orientationMatch(orientation) {
    const width = "CAST(json_extract(metadata, '$.Width') AS REAL)";
    const height = "CAST(json_extract(metadata, '$.Height') AS REAL)";
    const ratio = `nullif(${width}, 0) / ${height}`;
    if (orientation === 'landscape') return `${ratio} > 1.1`;
    if (orientation === 'portrait') return `${ratio} < 0.9`;
    if (orientation === 'square') return `${ratio} BETWEEN 0.9 AND 1.1`;
}

export async function pickRandomFile(db, { directory, content, orientation, auto }) {
    const prefix = directory ? directory + '/' : '';
    const query = subtree(filters({ accessStatus: 'normal' }), directory, prefix);
    filterContent(query, content);
    const where = query.clauses.join(' AND ');
    const match = orientationMatch(orientation);
    const preferred = match ? `${where} AND ${match}` : where;
    // 从行号范围等概率抽样。CROSS JOIN 让每次抽样都走一次主键查找，命中后立即停止。
    // 删除产生的空洞直接跳过，取相邻记录会让空洞后的文件更容易被抽到。
    const sample = await db.prepare(`
        WITH RECURSIVE draws(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM draws WHERE n < 32)
        SELECT id FROM draws CROSS JOIN files
        WHERE files.rowid = 1 + abs(random() % (SELECT max(rowid) FROM files)) AND ${preferred}
        LIMIT 1
    `).bind(...query.params).first();
    if (sample) return sample.id;

    // 小目录和稀有类型可能不在样本中。自动模式只有在整个范围都没有目标方向时才放宽方向。
    const fallback = auto && match;
    const row = await db.prepare(`
        SELECT id FROM files WHERE ${fallback ? where : preferred}
        ORDER BY ${fallback ? `CASE WHEN ${match} THEN 0 ELSE 1 END,` : ''} random() LIMIT 1
    `).bind(...query.params).first();
    return row?.id;
}
