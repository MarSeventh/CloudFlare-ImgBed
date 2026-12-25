import { fetchOthersConfig } from "./sysConfig";

export async function purgeFileBatch(env, origin, fileIds, directories) {
    if (!fileIds.length) return;
    const urls = fileIds.map(id => origin + '/file/' + id.split('/').map(encodeURIComponent).join('/'));
    const dirs = [...new Set(directories)];
    await Promise.all([
        purgeCFCache(env, urls),
        purgeRandomFileListCache(origin, ...dirs),
        purgePublicFileListCache(origin, ...dirs),
    ]);
}

export async function purgeCFCache(env, cdnUrl) {
    try {
        const othersConfig = await fetchOthersConfig(env);
        const { CF_ZONE_ID: cfZoneId, CF_EMAIL: cfEmail, CF_API_KEY: cfApiKey } = othersConfig.cloudflareApiToken;

        // 如果没有配置Cloudflare API，跳过缓存清除
        if (!cfZoneId || !cfEmail || !cfApiKey) {
            return;
        }

        const files = Array.isArray(cdnUrl) ? cdnUrl : [cdnUrl];
        for (let i = 0; i < files.length; i += 30) {
            await fetch(`https://api.cloudflare.com/client/v4/zones/${cfZoneId}/purge_cache`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Auth-Email': cfEmail, 'X-Auth-Key': cfApiKey },
                body: JSON.stringify({ files: files.slice(i, i + 30) }),
            });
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
