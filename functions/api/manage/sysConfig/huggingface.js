import { getDatabase } from '../../../utils/databaseAdapter.js';
import { HuggingFaceAPI } from '../../../utils/storage/huggingfaceAPI.js';
import { APIError, errorResponse, json, readJSON } from '../../../utils/apiResponse.js';
import { getUploadConfig, sameHfResource, syncRepoVisibility } from './upload.js';

export async function onRequest({ request, env }) {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    try {
        const { name, repo, storageType, action, confirmation } = await readJSON(request);
        const db = getDatabase(env);
        const settings = await getUploadConfig(db, env);
        const channels = settings.huggingface.channels;
        const channel = channels.find(item => item.name === name && sameHfResource(item, { repo, storageType }));
        if (!channel) throw new APIError('HF_CHANGED', 'Refresh the channel settings.', 409);

        const api = HuggingFaceAPI.fromChannel(channel);
        if (action === 'squash') {
            if (api.isBucket || confirmation !== channel.repo) throw new APIError('HF_REPO', 'Confirm the repository name.');
            await api.squashHistory();
            return json({ success: true });
        }
        if (action !== 'info' && action !== 'refresh') {
            throw new APIError('INVALID_INPUT', 'Unknown repository action.');
        }
        const info = await api.getRepoInfo(true);
        if (action === 'refresh' && info && channels.some(item => sameHfResource(item, channel) && item.isPrivate !== info.isPrivate)) {
            // 只更新已保存的渠道，避免刷新仓库时将环境变量里的凭据写入数据库。
            const key = 'manage@sysConfig@upload';
            const stored = JSON.parse(await db.get(key) || '{}');
            stored.huggingface ??= {};
            const saved = stored.huggingface.channels ??= [];
            syncRepoVisibility(saved, channel, info.isPrivate);
            if (!api.isBucket && repo === env.HF_REPO && env.HF_TOKEN) {
                const fixed = saved.find(item => item.savePath === 'environment variable');
                if (fixed) fixed.isPrivate = info.isPrivate;
                else saved.push({ savePath: 'environment variable', enabled: true, isPrivate: info.isPrivate });
            }
            await db.put(key, JSON.stringify(stored));
        }
        return json({ info });
    } catch (error) {
        return errorResponse(error);
    }
}
