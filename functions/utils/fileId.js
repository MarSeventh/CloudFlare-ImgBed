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
