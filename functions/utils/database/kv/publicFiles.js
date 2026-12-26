import { matchesFileType } from '../../mimeTypes.js';
import { publicExtensions } from '../publicFiles.js';

// KV 按目录缓存公开字段，搜索、翻页和方向切换复用同一份数据。
async function loadDirectory(db, { directory, recursive, cache, cacheKey }, projection) {
    const cached = await cache.match(cacheKey);
    if (cached && !cached.headers.has('X-Directory-Summary')) return { data: await cached.json(), fromCache: true };

    const { files, directories, totalCount } = await db.queryFiles({
        directory, count: -1, includeSubdirFiles: recursive, accessStatus: 'normal', projection
    });
    const data = projection === 'random'
        ? files.map(({ id, metadata }) => ({ name: id, ...metadata }))
        : { files, directories, totalCount };
    await cache.put(cacheKey, Response.json(data, { headers: { 'Cache-Control': 'public, max-age=86400' } }));
    return { data, fromCache: false };
}

export async function listPublicFiles(db, options) {
    const { search, type, start, count } = options;
    const { data, fromCache } = await loadDirectory(db, options, 'public');
    const extensions = publicExtensions.get(type);
    let files = data.files;
    if (search || extensions) {
        files = files.filter(({ id }) => {
            if (search && !id.toLowerCase().includes(search)) return false;
            if (!extensions) return true;
            const ext = id.slice(id.lastIndexOf('.') + 1).toLowerCase();
            return extensions.includes(ext) !== (type === 'other');
        });
    }
    return {
        files: files.slice(start, start + count), directories: data.directories,
        totalCount: search || type ? files.length : data.totalCount,
        fileCount: files.length, fromCache
    };
}

export async function pickRandomFile(db, options) {
    const { content, orientation, auto } = options;
    const { data } = await loadDirectory(db, options, 'random');
    const matching = data.filter(file => matchesFileType(file.FileType, file.name, content));
    let candidates = matching;
    if (orientation) {
        candidates = matching.filter(({ Width, Height }) => {
            if (!Width || !Height) return false;
            const ratio = Width / Height;
            if (orientation === 'landscape') return ratio > 1.1;
            if (orientation === 'portrait') return ratio < 0.9;
            return ratio >= 0.9 && ratio <= 1.1;
        });
        if (auto && !candidates.length) candidates = matching;
    }
    return candidates[Math.floor(Math.random() * candidates.length)]?.name;
}
