import { getFileTypeCategory } from './mimeTypes.js';

export function extractDirectory(filePath) {
    const lastSlashIndex = filePath.lastIndexOf('/');
    if (lastSlashIndex === -1) {
        return ''; // 根目录
    }
    return filePath.substring(0, lastSlashIndex + 1); // 包含最后的斜杠
}

export function queryIndexFiles(files, options = {}, { indexed = true, indexLastUpdated = Date.now() } = {}) {
    const {
        search = '',
        directory = '',
        start = 0,
        count = 50,
        channel = [],
        listType = [],
        accessStatus = [],
        label = [],
        fileType = [],
        channelName = [],
        includeTags = [],
        excludeTags = [],
        countOnly = false,
        includeSubdirFiles = false
    } = options;

    // 将参数统一转换为数组形式
    const channelArr = Array.isArray(channel) ? channel : (channel ? [channel] : []);
    const listTypeArr = Array.isArray(listType) ? listType : (listType ? [listType] : []);
    const accessStatusArr = Array.isArray(accessStatus) ? accessStatus : (accessStatus ? [accessStatus] : []);
    const labelArr = Array.isArray(label) ? label : (label ? [label] : []);
    const fileTypeArr = Array.isArray(fileType) ? fileType : (fileType ? [fileType] : []);
    const channelNameArr = Array.isArray(channelName) ? channelName : (channelName ? [channelName] : []);

    // 处理目录满足无头有尾的格式，根目录为空
    const dirPrefix = directory === '' || directory.endsWith('/') ? directory : directory + '/';

    let filteredFiles = files;
    // 目录过滤
    if (directory) {
        const normalizedDir = directory.endsWith('/') ? directory : directory + '/';
        filteredFiles = filteredFiles.filter(file => {
            const fileDir = file.metadata.Directory ? file.metadata.Directory : extractDirectory(file.id);
            return fileDir.startsWith(normalizedDir) || file.metadata.Directory === directory;
        });
    }

    // 渠道过滤（支持多选，OR 逻辑）
    if (channelArr.length > 0) {
        filteredFiles = filteredFiles.filter(file =>
            channelArr.some(ch => file.metadata.Channel?.toLowerCase() === ch.toLowerCase())
        );
    }

    // 列表类型过滤（黑白名单，支持多选，OR 逻辑）
    // White=白名单, Block=黑名单, None=未设置
    if (listTypeArr.length > 0) {
        filteredFiles = filteredFiles.filter(file => {
            const fileListType = file.metadata.ListType;
            return listTypeArr.some(lt => {
                if (lt === 'None') {
                    // 未设置：ListType 为空、undefined、null 或字符串 'None'
                    return !fileListType || fileListType === '' || fileListType === 'None';
                }
                return fileListType === lt;
            });
        });
    }

    // 访问状态筛选（综合判断 ListType 和 Label，支持多选，OR 逻辑）
    // 'normal' = 正常：非已屏蔽状态
    // 'blocked' = 已屏蔽：ListType === 'Block' || (Label === 'adult' && ListType !== 'White')
    // 注意：白名单优先，即使 Label 是 adult，只要 ListType 是 White 就是正常
    if (accessStatusArr.length > 0) {
        filteredFiles = filteredFiles.filter(file => {
            const fileListType = file.metadata.ListType;
            const fileLabel = file.metadata.Label;
            const isBlocked = fileListType === 'Block' || (fileLabel === 'adult' && fileListType !== 'White');

            return accessStatusArr.some(status => {
                if (status === 'normal') {
                    return !isBlocked;
                } else if (status === 'blocked') {
                    return isBlocked;
                }
                return false;
            });
        });
    }

    // 审查结果筛选 (label)（支持多选，OR 逻辑）
    // 'normal' 匹配 Label 为 'everyone', 'None', '', null, undefined
    // 'teen' 匹配 Label 为 'teen'
    // 'adult' 匹配 Label 为 'adult'
    if (labelArr.length > 0) {
        filteredFiles = filteredFiles.filter(file => {
            const fileLabel = file.metadata.Label;
            return labelArr.some(lbl => {
                if (lbl === 'normal') {
                    return !fileLabel || fileLabel === '' || fileLabel === 'None' || fileLabel === 'everyone';
                } else if (lbl === 'teen') {
                    return fileLabel === 'teen';
                } else if (lbl === 'adult') {
                    return fileLabel === 'adult';
                }
                return false;
            });
        });
    }

    // 文件类型筛选 (fileType)（支持多选，OR 逻辑）
    // 'image' 匹配 FileType 以 'image/' 开头
    // 'video' 匹配 FileType 以 'video/' 开头
    // 'audio' 匹配 FileType 以 'audio/' 开头
    // 'other' 匹配不属于以上三类的文件
    if (fileTypeArr.length > 0) {
        filteredFiles = filteredFiles.filter(file => {
            return fileTypeArr.includes(getFileTypeCategory(file.metadata.FileType));
        });
    }

    // 渠道名称筛选 (channelName)（支持多选，OR 逻辑）
    // 支持 "type:name" 格式（如 "TelegramNew:default"）或单独的名称
    if (channelNameArr.length > 0) {
        filteredFiles = filteredFiles.filter(file => {
            const fileChannel = file.metadata.Channel;
            const fileChannelName = file.metadata.ChannelName;

            return channelNameArr.some(filterValue => {
                // 检查是否是 "type:name" 格式
                if (filterValue.includes(':')) {
                    const [type, name] = filterValue.split(':', 2);
                    // 同时匹配渠道类型和名称（大小写敏感）
                    return fileChannel === type && fileChannelName === name;
                } else {
                    // 只匹配名称（向后兼容）
                    return fileChannelName === filterValue;
                }
            });
        });
    }

    // 标签过滤（独立于搜索关键字）
    if (includeTags.length > 0 || excludeTags.length > 0) {
        filteredFiles = filteredFiles.filter(file => {
            const fileTags = (file.metadata.Tags || []).map(t => t.toLowerCase());

            // 检查必须包含的标签
            if (includeTags.length > 0) {
                const hasAllIncludeTags = includeTags.every(tag =>
                    fileTags.includes(tag.toLowerCase())
                );
                if (!hasAllIncludeTags) {
                    return false;
                }
            }

            // 检查必须排除的标签
            if (excludeTags.length > 0) {
                const hasAnyExcludeTag = excludeTags.some(tag =>
                    fileTags.includes(tag.toLowerCase())
                );
                if (hasAnyExcludeTag) {
                    return false;
                }
            }

            return true;
        });
    }

    // 搜索过滤（仅关键字）
    if (search) {
        const searchLower = search.toLowerCase();
        filteredFiles = filteredFiles.filter(file => {
            const matchesKeyword =
                file.metadata.FileName?.toLowerCase().includes(searchLower) ||
                file.id.toLowerCase().includes(searchLower);
            return matchesKeyword;
        });
    }

    // 如果只需要总数
    if (countOnly) {
        return {
            success: true,
            totalCount: filteredFiles.length,
            indexLastUpdated
        };
    }

    if (!indexed) {
        filteredFiles.sort((a, b) => b.metadata.TimeStamp - a.metadata.TimeStamp);
    }

    // 分页处理
    const totalCount = filteredFiles.length;

    let resultFiles = filteredFiles;

    // 计算当前目录下的直接文件（不包含子目录文件）
    const directFiles = filteredFiles.filter(file => {
        const fileDir = file.metadata.Directory ? file.metadata.Directory : extractDirectory(file.id);
        return fileDir === dirPrefix;
    });
    const directFileCount = directFiles.length;

    // 如果不包含子目录文件，获取当前目录下的直接文件
    if (!includeSubdirFiles) {
        resultFiles = directFiles;
    }

    if (count !== -1) {
        const startIndex = Math.max(0, start);
        const endIndex = startIndex + Math.max(1, count);
        resultFiles = resultFiles.slice(startIndex, endIndex);
    }

    // 提取目录信息
    const directories = new Set();
    filteredFiles.forEach(file => {
        const fileDir = file.metadata.Directory ? file.metadata.Directory : extractDirectory(file.id);
        if (fileDir && fileDir.startsWith(dirPrefix)) {
            const relativePath = fileDir.substring(dirPrefix.length);
            const firstSlashIndex = relativePath.indexOf('/');
            if (firstSlashIndex !== -1) {
                const subDir = dirPrefix + relativePath.substring(0, firstSlashIndex);
                directories.add(subDir);
            }
        }
    });

    // 直接子文件夹数目
    const directFolderCount = directories.size;

    return {
        files: resultFiles,
        directories: Array.from(directories),
        totalCount: totalCount,
        directFileCount: directFileCount,
        directFolderCount: directFolderCount,
        indexLastUpdated,
        isIndexedResponse: indexed,
        returnedCount: resultFiles.length,
        success: true
    };

}
