import { createRemoteD1 } from '../common/remoteD1.js';
import { prepareDatabase } from '../common/schema.js';

// 只在未指定数据库时按 Worker 名称查找。列表的 name 过滤可能返回相似名称。
async function resolveDatabase(env, request) {
    const worker = env.WORKER_NAME || 'cloudflare-imgbed';
    if (!/^[a-zA-Z0-9_-]+$/.test(worker)) throw new Error('Invalid Worker name for D1 creation.');
    const name = worker + '-db';
    const account = encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID);
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database`;
    const headers = {
        Authorization: 'Bearer ' + env.CLOUDFLARE_API_TOKEN,
        'Content-Type': 'application/json',
    };

    async function find() {
        const pageSize = 100;
        for (let page = 1; ; page++) {
            const query = new URLSearchParams({ name, page, per_page: pageSize });
            const response = await request(endpoint + '?' + query, { method: 'GET', headers, redirect: 'error' });
            const body = await response.json().catch(() => null);
            if (!response.ok || !body?.success || !Array.isArray(body.result)) {
                throw new Error(`Cannot list D1 databases (HTTP ${response.status}). Check the account and D1 Edit permission.`);
            }
            const match = body.result.find(database => database.name === name);
            if (match) return match;
            const totalPages = body.result_info?.total_pages;
            if (totalPages != null && page >= totalPages) return null;
            if (totalPages == null && body.result.length < pageSize) return null;
        }
    }

    let database = await find();
    if (!database) {
        const response = await request(endpoint, {
            method: 'POST', headers, body: JSON.stringify({ name }), redirect: 'error',
        });
        const body = await response.json().catch(() => null);
        if (response.ok && body?.success) {
            database = body.result;
        } else if (response.status === 409 || body?.errors?.some(error => error.code === 7502)) {
            // 另一次部署可能已抢先创建同名库。
            database = await find();
        } else {
            throw new Error(`Cannot create D1 database (HTTP ${response.status}). Check D1 Edit permission and database quota.`);
        }
    }
    if (database?.name !== name || typeof database.uuid !== 'string' || !database.uuid.trim()) {
        throw new Error('Cloudflare did not confirm the expected D1 database name and ID.');
    }
    return { id: database.uuid, name };
}

export async function prepareWorkerDatabase(env, request = fetch) {
    // 与业务层保持一致：同时配置两种绑定时实际使用 KV，不修改未使用的 D1。
    if (env.KV_NAMESPACE_ID) return null;
    if (!env.CLOUDFLARE_ACCOUNT_ID?.trim() || !env.CLOUDFLARE_API_TOKEN?.trim()) {
        throw new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to prepare D1.');
    }
    async function timedRequest(url, options) {
        try {
            return await request(url, { ...options, signal: AbortSignal.timeout(60000) });
        } catch {
            // 网络错误可能包含 Authorization 请求头，避免写入 Actions 日志。
            throw new Error('Cannot reach the Cloudflare D1 API. Check the token and network connection.');
        }
    }
    const database = env.D1_DATABASE_ID
        ? { id: env.D1_DATABASE_ID }
        : await resolveDatabase(env, timedRequest);
    const db = createRemoteD1({
        CF_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
        CF_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
        CF_D1_DATABASE_ID: database.id,
    }, timedRequest);
    let changes;
    try {
        changes = await prepareDatabase(db);
    } catch (error) {
        if (error.message !== 'Database unavailable') throw error;
        throw new Error('Cannot query D1. Check the database ID, account ID and D1 Edit permission.');
    }
    console.log(`D1 ready. Applied ${changes} schema changes.`);
    return database;
}
