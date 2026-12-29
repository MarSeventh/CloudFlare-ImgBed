import { runtimeCapabilities } from '../../../../deploy/common/runtime.js';
import { createMoveBatch, moveFile } from '../../../utils/fileMove.js';
import { purgeFileBatch } from '../../../utils/purgeCache.js';
import { getDatabase } from '../../../utils/databaseAdapter.js';
import { mapConcurrent, resolveBatch, runBatch } from '../../../utils/fileBatch.js';
import { isFileId } from '../../../utils/fileId.js';
import { sanitizeUploadFolder } from '../../../upload/uploadTools.js';

export async function onRequest(context) {
    const url = new URL(context.request.url);
    try {
        const path = decodeURIComponent(context.params.path).split(',').join('/');
        const dist = url.searchParams.get('dist') || '';
        if (url.searchParams.get('folder') === 'true') {
            const result = await moveBatch(context, { folder: path, dist, cursor: url.searchParams.get('cursor') });
            return Response.json(result);
        }
        if (!isFileId(path)) throw new Error('Invalid file ID');
        const result = await moveBatch(context, { fileIds: [path], dist });
        const item = result.details[0];
        if (!item.success) {
            return Response.json({ success: false, error: item.error }, { status: item.error === 'CONFLICT' ? 409 : 400 });
        }
        return Response.json({ ...item, success: result.success, indexPending: result.indexPending }, {
            status: result.success ? 200 : 500,
        });
    } catch (error) {
        return Response.json({ success: false, error: error.message }, { status: 400 });
    }
}

export function moveBatch(context, payload) {
    return runBatch(context, 'move', payload, movePage);
}

async function movePage(context, payload, budget) {
    const { env, request } = context;
    const db = getDatabase(env);
    if (typeof payload?.dist !== 'string') throw new Error('dist is required');
    const dist = sanitizeUploadFolder(payload.dist);
    const { folder, fileIds, nextCursor, hasMore } = await resolveBatch(db, env, 'move', payload);
    let destination = dist ? dist + '/' : '';
    if (folder) {
        // WebDAV 的 MOVE 指定完整目标路径，管理端指定目标父目录。
        const target = payload.targetFolder ?? (destination + folder.split('/').pop());
        if (!isFileId(target)) throw new Error('Invalid folder');
        if (target === folder) throw new Error('SAME_PATH');
        if (target.startsWith(folder + '/')) throw new Error('DESTINATION_INSIDE_SOURCE');
        destination = target + '/';
    }

    // 扁平多选可能包含来自不同目录的同名文件，按选择顺序保留第一个目标。
    const batch = createMoveBatch(db, env, budget, fileIds.length);
    const targets = new Set();
    const details = await mapConcurrent(fileIds, runtimeCapabilities(env).fileConcurrency, async fileId => {
        const relative = folder ? fileId.slice(folder.length + 1) : fileId.split('/').pop();
        const newFileId = destination + relative;
        const item = { fileId, newFileId, success: false };
        if (!isFileId(fileId) || !isFileId(newFileId)) return { ...item, error: 'INVALID_FILE' };
        if (fileId === newFileId) return { ...item, error: 'SAME_PATH' };
        if (targets.has(newFileId)) return { ...item, error: 'CONFLICT' };
        targets.add(newFileId);
        try {
            const result = await moveFile(batch, fileId, newFileId);
            if (result.error) return { ...item, error: result.error, retryable: result.retryable };
            return { ...item, success: true, cleanupPending: result.cleanupPending };
        } catch (error) {
            console.error('Move file failed:', error);
            return { ...item, error: 'MOVE_FAILED', retryable: true };
        }
    });

    const processed = details.filter(item => item.success).map(({ fileId, newFileId }) => ({ fileId, newFileId }));
    const indexPending = !await batch.moves.flush() || details.some(item => item.error === 'VERIFY_MOVE');
    if (processed.length) {
        const sources = processed.map(item => item.fileId);
        const directories = processed.flatMap(item => [item.fileId, item.newFileId])
            .map(id => id.split('/').slice(0, -1).join('/'));
        context.waitUntil(purgeFileBatch(env, new URL(request.url).origin, sources, directories));
    }

    const failed = details.filter(item => !item.success).map(item => item.fileId);
    const cleanupPending = details.some(item => item.cleanupPending);
    return {
        success: !failed.length && !indexPending && !cleanupPending && !hasMore,
        processed, failed, details, indexPending, cleanupPending, nextCursor, hasMore,
    };
}
