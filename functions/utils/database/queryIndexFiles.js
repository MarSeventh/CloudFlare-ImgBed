import { getFileTypeCategory } from '../mimeTypes.js';

// 全目录查询只保留调用方需要的字段，避免随机图、公开浏览和标签补全持有全部元数据。
export const FILE_PROJECTIONS = new Map([
    ['random', ['FileType', 'Width', 'Height']],
    ['public', ['FileType', 'TimeStamp', 'FileSize']],
    ['tags', ['Tags']]
]);

function projectFile(file, fields) {
    const metadata = {};
    for (const key of fields) {
        if (file.metadata[key] != null) metadata[key] = file.metadata[key];
    }
    return { id: file.id, metadata };
}

export function extractDirectory(filePath) {
    return filePath.slice(0, filePath.lastIndexOf('/') + 1);
}

function values(value) {
    return Array.isArray(value) ? value : value ? [value] : [];
}

// 同类条件取并集，不同条件取交集。先处理枚举条件，再检查文件名和标签。
export function createFileFilter(options) {
    const channels = new Set(values(options.channel).map(name => name.toLowerCase()));
    const names = new Set();
    const qualifiedNames = new Set();
    for (const name of values(options.channelName)) {
        if (name.includes(':')) qualifiedNames.add(name.split(':', 2).join(':'));
        else names.add(name);
    }
    const listTypes = new Set(values(options.listType));
    const access = new Set(values(options.accessStatus));
    const labels = new Set(values(options.label));
    const types = new Set(values(options.fileType));
    const keyword = options.search?.toLowerCase();
    const include = values(options.includeTags).map(tag => tag.toLowerCase());
    const exclude = values(options.excludeTags).map(tag => tag.toLowerCase());

    if (!channels.size && !names.size && !qualifiedNames.size && !listTypes.size && !access.size &&
        !labels.size && !types.size && !keyword && !include.length && !exclude.length) return null;

    return ({ id, metadata }) => {
        if (channels.size && !channels.has(metadata.Channel?.toLowerCase())) return false;
        if (names.size || qualifiedNames.size) {
            if (!names.has(metadata.ChannelName) &&
                !qualifiedNames.has(metadata.Channel + ':' + metadata.ChannelName)) return false;
        }
        if (listTypes.size && !listTypes.has(metadata.ListType || 'None')) return false;
        if (access.size) {
            const blocked = metadata.ListType === 'Block' || (metadata.Label === 'adult' && metadata.ListType !== 'White');
            if (!access.has(blocked ? 'blocked' : 'normal')) return false;
        }
        if (labels.size) {
            const label = metadata.Label;
            if (!label || label === 'None' || label === 'everyone') {
                if (!labels.has('normal')) return false;
            } else if ((label !== 'teen' && label !== 'adult') || !labels.has(label)) return false;
        }
        if (types.size && !types.has(getFileTypeCategory(metadata.FileType))) return false;
        if (keyword && !metadata.FileName?.toLowerCase().includes(keyword) && !id.toLowerCase().includes(keyword)) return false;
        if (include.length || exclude.length) {
            const tags = (metadata.Tags || []).map(tag => tag.toLowerCase());
            if (include.some(tag => !tags.includes(tag)) || exclude.some(tag => tags.includes(tag))) return false;
        }
        return true;
    };
}

// 按索引顺序逐块统计。仅取文件时，凑齐一页即可结束筛选。
export function createIndexQuery(options, { indexed = true, indexLastUpdated = Date.now() } = {}) {
    // 全站汇总与文件分页复用分块读取和完整性校验。汇总只保留自己的统计，不需要目录信息。
    if (options.collector) return options.collector;
    const { directory = '', start = 0, count = 50, countOnly, includeSubdirFiles, filesOnly } = options;
    const prefix = directory && !directory.endsWith('/') ? directory + '/' : directory;
    const matches = createFileFilter(options);
    const fields = FILE_PROJECTIONS.get(options.projection);
    const files = [];
    const directories = new Map();
    const offset = count === -1 ? 0 : Math.max(0, start);
    const limit = count === -1 ? Infinity : Math.max(1, count);
    let totalCount = 0;
    let directFileCount = 0;

    function append(chunk) {
        for (const file of chunk) {
            const dir = file.metadata.Directory || extractDirectory(file.id);
            if (prefix && !dir.startsWith(prefix) && dir !== directory) continue;
            if (matches && !matches(file)) continue;
            totalCount++;
            if (countOnly) continue;
            if (dir === prefix) {
                directFileCount++;
            } else {
                const separator = filesOnly ? -1 : dir.indexOf('/', prefix.length);
                if (separator !== -1) {
                    const child = dir.slice(0, separator);
                    directories.set(child, (directories.get(child) || 0) + 1);
                }
                if (!includeSubdirFiles) continue;
            }
            const position = includeSubdirFiles ? totalCount : directFileCount;
            if (position > offset && files.length < limit) {
                files.push(fields ? projectFile(file, fields) : file);
                if (filesOnly && files.length === limit) return true;
            }
        }
    }

    function result() {
        if (countOnly) return { success: true, totalCount, indexLastUpdated };
        if (filesOnly) return { success: true, files, indexLastUpdated, isIndexedResponse: indexed, returnedCount: files.length };
        return {
            success: true, files, directories: [...directories.keys()], totalCount, directFileCount,
            directoryCounts: options.withDirectoryCounts ? Object.fromEntries(directories) : undefined,
            directFolderCount: directories.size, indexLastUpdated,
            isIndexedResponse: indexed, returnedCount: files.length
        };
    }

    return { prefix, matches, append, result };
}

export function queryIndexFiles(files, options = {}, info = {}) {
    const query = createIndexQuery(options, info);
    if (info.indexed === false && !options.countOnly) {
        files.sort((a, b) => b.metadata.TimeStamp - a.metadata.TimeStamp);
    }
    query.append(files);
    return query.result();
}
