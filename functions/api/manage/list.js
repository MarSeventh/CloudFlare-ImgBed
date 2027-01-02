import { readIndex, getIndexInfo } from '../../utils/indexManager.js';
import { getDatabase } from '../../utils/databaseAdapter.js';
import { getListOperation } from '../../utils/auth/managePermissions.js';
import { createMetadataViewContext, serializeFileRecordForManagement } from '../../utils/metadata/metadataView.js';
import { maybeCleanupExpiredFiles } from '../../utils/fileExpiryService.js';
import { databaseStatus, runDatabaseMigrations, startBackgroundMigrations } from '../../../database/migrate.js';
import { migrationUnavailable } from '../../utils/migrationResponse.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

// 旧版维护接口返回纯文本。原生索引由数据库维护，保留成功状态并明确告知无需操作。
async function handleIndexAction(context, action) {
    const { index } = getDatabase(context.env);
    if (action === 'index-storage-stats') {
        const stats = index ? await index.storageStats() : { success: true, isChunked: false };
        return Response.json(stats, { headers: corsHeaders });
    }
    if (!index) {
        return new Response('The database maintains its own indexes. No action needed.', { headers: corsHeaders });
    }

    if (action === 'rebuild') {
        context.waitUntil(index.rebuild(processed => console.log(`Rebuilt ${processed} files...`)));
        return new Response('Index rebuilt asynchronously', { headers: corsHeaders });
    }
    if (action === 'merge-operations') {
        context.waitUntil(index.maintain());
        return new Response('Operations merged into index asynchronously', { headers: corsHeaders });
    }
    if (action === 'delete-operations') {
        const { more } = await index.clearOperations();
        const message = more ? 'More operations remain. Repeat the request to continue.' : 'All operations deleted';
        return new Response(message, { status: more ? 202 : 200, headers: corsHeaders });
    }
}

function listOptions(params) {
    const start = parseInt(params.get('start'), 10) || 0;
    const count = parseInt(params.get('count'), 10) || 50;
    const fast = params.get('fast');
    const filesOnly = count > 0 && params.get('filesOnly') === 'true';
    const includeSubdirFiles = params.get('recursive') === 'true';
    const withDirectoryCounts = params.get('directoryCounts') === 'true';
    const fromTime = Number(params.get('fromTime'));
    const fromId = params.get('fromId');
    const values = name => (params.get(name) || '').split(',').map(value => value.trim()).filter(Boolean);
    let directory = (params.get('dir') || '').replace(/\.\./g, '_').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (directory.startsWith('/')) directory = directory.slice(1);
    if (directory && !directory.endsWith('/')) directory += '/';

    return {
        start, count, directory, filesOnly,
        from: filesOnly && fromId && Number.isSafeInteger(fromTime) && fromTime > 0
            ? { id: fromId, uploaded: fromTime } : null,
        fast: start === 0 && count > 0 && (fast === 'true' || fast === 'sync') ? fast : null,
        search: (params.get('search') || '').trim(),
        channel: values('channel'),
        listType: values('listType'),
        accessStatus: values('accessStatus'),
        label: values('label'),
        fileType: values('fileType'),
        channelName: values('channelName'),
        includeTags: values('includeTags'),
        excludeTags: values('excludeTags'),
        includeSubdirFiles, withDirectoryCounts,
        includeDirectories: !includeSubdirFiles || withDirectoryCounts || params.get('includeDirectories') !== 'false',
        countOnly: count === -1 && params.get('sum') === 'true',
        fallbackToDatabase: true,
    };
}

export async function onRequest(context) {
    const url = new URL(context.request.url);
    const operation = getListOperation(url);
    if (!operation) {
        return new Response('Unknown list action', { status: 400, headers: corsHeaders });
    }

    const { action } = operation;
    const params = url.searchParams;
    const blocking = context.data?.blockingMigration;
    if (blocking && action === 'info') return migrationUnavailable(blocking, true);
    try {
        if (action === 'database-status' || action === 'database-retry') {
            const retry = action === 'database-retry';
            const method = retry ? 'POST' : 'GET';
            if (context.request.method !== method) {
                return new Response('Method not allowed', { status: 405, headers: { ...corsHeaders, Allow: method } });
            }
            try {
                const database = retry
                    ? await runDatabaseMigrations(context.env, { retry: true, maxBatches: 1 })
                    : blocking ?? await databaseStatus(context.env);
                return Response.json({ success: true, database }, { headers: corsHeaders });
            } catch {
                return Response.json({ success: false, error: 'Database unavailable' }, { status: 503, headers: corsHeaders });
            }
        }
        if (action && action !== 'info') return await handleIndexAction(context, action);

        maybeCleanupExpiredFiles(context);
        if (action === 'info') {
            const info = await getIndexInfo(context, {
                trendOnly: params.get('trendOnly') === 'true',
                timezoneOffset: params.get('timezoneOffset'),
                maxPoints: params.get('trendMaxPoints'),
                seriesLimit: params.get('trendSeriesLimit'),
                startDate: params.get('trendStartDate'),
                endDate: params.get('trendEndDate')
            });
            if (params.get('trendOnly') !== 'true') {
                info.database = await databaseStatus(context.env);
            }
            return Response.json(info, { status: info.success ? 200 : 503, headers: corsHeaders });
        }

        const options = listOptions(params);
        const result = await readIndex(context, options);
        if (!result.success) {
            return Response.json({ error: 'File list unavailable' }, { status: 503, headers: corsHeaders });
        }
        if (options.countOnly) {
            return Response.json({ sum: result.totalCount, indexLastUpdated: result.indexLastUpdated }, { headers: corsHeaders });
        }
        if (result.indexSyncing && options.fast === 'sync') {
            return Response.json({ indexSyncing: true }, { headers: corsHeaders });
        }

        const db = getDatabase(context.env);
        const metadataViewContext = await createMetadataViewContext(db, context.env);

        const compatibleFiles = await Promise.all(
            result.files.map(file => serializeFileRecordForManagement(db, context.env, file, metadataViewContext))
        );

        return Response.json({
            files: compatibleFiles,
            directories: options.includeDirectories ? result.directories : [],
            directoryCounts: result.directoryCounts,
            totalCount: result.totalCount,
            directFileCount: options.includeDirectories ? result.directFileCount : undefined,
            directFolderCount: options.includeDirectories ? result.directFolderCount : undefined,
            returnedCount: result.returnedCount,
            indexLastUpdated: result.indexLastUpdated,
            indexSyncing: result.indexSyncing,
            isIndexedResponse: result.isIndexedResponse
        }, { headers: corsHeaders });

    } catch (error) {
        console.error('Error in list-indexed API:', error);
        return new Response(JSON.stringify({
            error: 'Internal server error',
            message: error.message
        }), {
            status: 500,
            headers: { "Content-Type": "application/json", ...corsHeaders }
        });
    } finally {
        // 管理端已完成鉴权。只在文件管理和系统状态的读取请求后继续迁移，跳过 API 令牌和手动重试。
        if (!blocking && context.request.method === 'GET' && !context.request.headers.has('Authorization') &&
            ['', 'info', 'database-status'].includes(action) && params.get('trendOnly') !== 'true') {
            const task = startBackgroundMigrations(context.env);
            if (task) context.waitUntil(task);
        }
    }
}
