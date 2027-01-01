// 恢复一批文件记录或设置，批量写入策略由数据库适配器负责。
import { getDatabase } from '../../../../utils/databaseAdapter.js';
import { cleanPersistedMetadata } from '../../../../utils/metadata/metadataSecurity.js';
import { purgeCFCache, purgeFileAccessCache } from '../../../../utils/purgeCache.js';

// CORS 跨域响应头
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

/**
 * 创建 JSON 响应
 */
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders,
    },
  });
}

/**
 * 创建错误响应
 */
function errorResponse(message, status = 400, details = null) {
  const responseData = { success: false, error: message };
  if (details) {
    responseData.details = details;
  }
  return jsonResponse(responseData, status);
}

/**
 * 处理 POST 请求 - 恢复一批文件数据
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    // 解析请求体
    let body;
    try {
      body = await request.json();
    } catch (parseError) {
      return errorResponse('Invalid JSON in request body', 400);
    }

    // 验证请求体
    const { type, data } = body;
    
    if (!type || !['files', 'settings'].includes(type)) {
      return errorResponse('type must be "files" or "settings"', 400);
    }
    
    if (!data || typeof data !== 'object') {
      return errorResponse('data must be an object', 400);
    }

    const db = getDatabase(env);
    const entries = Object.entries(data);
    const records = [];
    const errors = [];
    for (const [key, item] of entries) {
      if (type === 'settings') {
        // 兼容含 manage@ 前缀的旧备份。错误信息仍使用备份中的键名。
        const settingKey = key.startsWith('manage@') ? key : 'manage@' + key;
        let value = typeof item === 'string' ? item : JSON.stringify(item);
        if (settingKey === 'manage@sysConfig@security') {
          // 保留账号 ID，但不能因恢复旧设置而让之前已撤销的会话重新生效。
          try {
            const settings = JSON.parse(value);
            const accounts = settings?.auth?.user?.accounts;
            if (Array.isArray(accounts) && accounts.length) {
              for (const account of accounts) account.revision = crypto.randomUUID();
              value = JSON.stringify(settings);
            }
          } catch {
            errors.push({ key, error: 'Invalid security settings' });
            continue;
          }
        }
        records.push({ originalKey: key, key: settingKey, value });
        continue;
      }

      if (key.startsWith('manage@') || (!item?.metadata && !item?.value)) {
        errors.push({ key, error: 'Invalid file record' });
        continue;
      }
      records.push({
        key,
        value: item.value || '',
        metadata: cleanPersistedMetadata(item.metadata || {}),
      });
    }

    const failures = await db.restoreBatch(type, records);
    for (const { record, error } of failures) {
      errors.push({ key: record.originalKey ?? record.key, error: error.message });
    }
    // 恢复可能覆盖原有文件的访问状态或站点访问规则，只清理写入成功的部分。
    const failedKeys = new Set(failures.map(({ record }) => record.key));
    const restored = records.map(record => record.key).filter(key => !failedKeys.has(key));
    const url = new URL(request.url);
    if (type === 'files' && restored.length) {
      context.waitUntil(purgeCFCache(env, url.origin, restored));
    } else if (type === 'settings' && restored.includes('manage@sysConfig@security')) {
      context.waitUntil(purgeFileAccessCache(env, url.hostname));
    }
    return jsonResponse({
      success: true,
      restoredCount: entries.length - errors.length,
      failedCount: errors.length,
      errors: errors.length ? errors.slice(0, 10) : undefined,
    });

  } catch (error) {
    console.error('Error in BatchRestoreChunkAPI:', error);
    return errorResponse(`Server error: ${error.message}`, 500);
  }
}

/**
 * 处理 OPTIONS 请求 - CORS 预检
 */
export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

/**
 * 默认请求处理器
 */
export async function onRequest(context) {
  const { request } = context;

  if (request.method === 'POST') {
    return onRequestPost(context);
  }

  if (request.method === 'OPTIONS') {
    return onRequestOptions();
  }

  return errorResponse('Method not allowed', 405);
}
