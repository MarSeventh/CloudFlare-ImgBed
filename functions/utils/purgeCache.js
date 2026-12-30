import { getOthersConfig } from '../api/manage/sysConfig/others.js';
import { getDatabase } from './databaseAdapter.js';

export async function purgeFileBatch(env, origin, fileIds, directories) {
    if (!fileIds.length) return;
    const dirs = [...new Set(directories)];
    await Promise.all([
        purgeCFCache(env, origin, fileIds),
        purgeRandomFileListCache(origin, ...dirs),
        purgePublicFileListCache(origin, ...dirs),
    ]);
}

export async function purgeCFCache(env, origin, fileIds) {
    const ids = Array.isArray(fileIds) ? fileIds : [fileIds];
    if (typeof env.purgeFileCache === 'function') return env.purgeFileCache(ids);

    // 域名缓存按路径前缀清除，覆盖带查询参数的变体。超出前缀深度上限时保留原 URL 清理。
    const host = new URL(origin).host;
    const prefixes = [];
    const files = [];
    for (const id of ids) {
        const parts = id.split('/');
        const path = '/file/' + parts.map(encodeURIComponent).join('/');
        if (parts.length + 1 <= 31) prefixes.push(host + path);
        else files.push(origin + path);
    }
    if (prefixes.length) await purgeZoneCache(env, 'prefixes', prefixes);
    if (files.length) await purgeZoneCache(env, 'files', files);
}

export async function purgeFileAccessCache(env, hostname) {
    if (typeof env.purgeFileCache === 'function') return env.purgeFileCache();
    return purgeZoneCache(env, 'prefixes', [hostname + '/file/']);
}

async function purgeZoneCache(env, key, items) {
    try {
        const othersConfig = await getOthersConfig(getDatabase(env), env);
        const { CF_ZONE_ID: cfZoneId, CF_EMAIL: cfEmail, CF_API_KEY: cfApiKey } = othersConfig.cloudflareApiToken;

        // 如果没有配置Cloudflare API，跳过缓存清除
        if (!cfZoneId || !cfEmail || !cfApiKey) {
            return;
        }

        for (let i = 0; i < items.length; i += 30) {
            const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${cfZoneId}/purge_cache`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Auth-Email': cfEmail, 'X-Auth-Key': cfApiKey },
                body: JSON.stringify({ [key]: items.slice(i, i + 30) }),
            });
            if (!response.ok || !(await response.json()).success) {
                console.warn('Cloudflare zone cache purge failed:', response.status);
            }
        }
    } catch (error) {
        console.error('Failed to purge CF cache:', error.message || error);
    }
}

export async function purgeRandomFileListCache(origin, ...dirs) {
    try {
        const cache = caches.default;
        // cache.delete有bug，通过写入一个max-age=0的response来清除缓存
        const nullResponse = new Response(null, {
            headers: { 'Cache-Control': 'max-age=0' },
        });

        for (const dir of dirs) {
            await cache.put(`${origin}/api/randomFileList?dir=${encodeURIComponent(dir)}`, nullResponse);
        }
    } catch (error) {
        console.error('Failed to clear randomFileList cache:', error);
    }
}

export async function purgePublicFileListCache(origin, ...dirs) {
    try {
        const cache = caches.default;
        // cache.delete有bug，通过写入一个max-age=0的response来清除缓存
        const nullResponse = new Response(null, {
            headers: { 'Cache-Control': 'max-age=0' },
        });

        for (const dir of dirs) {
            // 清除递归和非递归两种缓存
            await cache.put(`${origin}/api/publicFileList?dir=${encodeURIComponent(dir)}&recursive=false`, nullResponse);
            await cache.put(`${origin}/api/publicFileList?dir=${encodeURIComponent(dir)}&recursive=true`, nullResponse);
        }
    } catch (error) {
        console.error('Failed to clear publicFileList cache:', error);
    }
}
