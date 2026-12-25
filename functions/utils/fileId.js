// 临时上传分片没有文件时间戳，正常文件也可以使用 chunk_ 前缀。
export function isFileRecord(name, metadata) {
    return !name.startsWith('manage@') && Number(metadata?.TimeStamp) > 0;
}

// 文件和系统设置共用数据库，只有文件 ID 才能交给文件操作接口。
export function isFileId(fileId) {
    if (typeof fileId !== 'string' || !fileId || fileId.startsWith('manage@')) {
        return false;
    }
    if (fileId.includes('\\') || /[\u0000-\u001f]/.test(fileId)) {
        return false;
    }
    return fileId.split('/').every(part => part && part !== '.' && part !== '..');
}
