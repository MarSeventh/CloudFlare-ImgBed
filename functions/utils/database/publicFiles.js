// 公开浏览根据路径后缀分类，ogg 同时属于视频和音频。管理端按 MIME 分类。
const images = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'];
const videos = ['mp4', 'webm', 'ogg', 'mov', 'm4v', 'mkv', 'avi', '3gp', 'mpeg', 'mpg', 'flv', 'wmv', 'ts', 'rmvb'];
const audio = ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'wma', 'ape', 'opus'];
export const publicExtensions = new Map([
    ['image', images], ['video', videos], ['audio', audio],
    ['other', [...new Set([...images, ...videos, ...audio])]]
]);

// 公开列表沿用 Array.slice(start, start + count) 的负数语义。
export function publicPageRange(total, start, count) {
    // 正常分页由 SQL 截止到最后一条，避免缓存的总数使新上传的文件被截断。
    if (start >= 0 && count > 0) return { offset: start, limit: count };
    const position = n => n < 0 ? Math.max(0, total + n) : Math.min(n, total);
    const offset = position(start);
    return { offset, limit: Math.max(0, position(start + count) - offset) };
}
