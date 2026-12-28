import { purgeCFCache, purgeRandomFileListCache, purgePublicFileListCache } from "../../../utils/purgeCache";
import { fileSaves } from '../../../utils/database/fileChanges.js';
import { getDatabase } from "../../../utils/databaseAdapter.js";
import { cleanPersistedMetadata } from "../../../utils/metadata/metadataSecurity.js";

export async function onRequest(context) {
    // Contents of context object
    const {
      request, // same as existing Worker API
      env, // same as existing Worker API
      params, // if filename includes [id] or [[path]]
      waitUntil, // same as ctx.waitUntil in existing Worker API
    } = context;

    // 组装 CDN URL
    const url = new URL(request.url);

    if (params.path) {
      params.path = String(params.path).split(',').join('/');
    }
    const cdnUrl = `https://${url.hostname}/file/${params.path}`;

    // 解码params.path
    params.path = decodeURIComponent(params.path);

    //read the metadata
    const db = getDatabase(env);
    const value = await db.getWithMetadata(params.path);

    //change the metadata
    const metadata = cleanPersistedMetadata({ ...value.metadata, ListType: 'White' });
    const changes = fileSaves(db);
    if (!await changes.update(params.path, value, metadata)) {
        return Response.json({ success: false, error: { code: 'FILE_CHANGED' } }, { status: 409 });
    }
    waitUntil(changes.flush());
    const info = JSON.stringify({ success: true, listType: metadata.ListType });

    // 清除CDN缓存
    await purgeCFCache(env, cdnUrl);

    // 清除 randomFileList 等API缓存
    const normalizedFolder = params.path.split('/').slice(0, -1).join('/');
    await purgeRandomFileListCache(url.origin, normalizedFolder);
    await purgePublicFileListCache(url.origin, normalizedFolder);

    return new Response(info);
}
