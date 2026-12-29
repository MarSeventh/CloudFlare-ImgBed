import { resolveDatabaseBinding } from '../../database/binding.js';
import { runtimeCapabilities } from '../../deploy/common/runtime.js';
import { D1Database } from './database/d1/adapter.js';
import { KVAdapter } from './database/kv/adapter.js';

// 业务层通过适配器查询文件、读写设置和处理到期记录。只有维护独立快照的适配器提供 index。
// 部署层负责提供 KV 或 D1 绑定，Node 通过 SqliteD1 复用 D1 的查询实现。

export function checkDatabaseConfig(env) {
    const source = resolveDatabaseBinding(env);
    const usingKV = source?.usingKV === true;
    const usingD1 = source?.usingKV === false;
    return {
        usingKV,
        usingD1,
        configured: source !== null,
        capabilities: {
            indexRebuild: usingKV,
            duplicateScan: usingD1 && runtimeCapabilities(env).duplicateScan && typeof source.binding.getChangeToken === 'function'
        }
    };
}

// 查询和写入只依赖适配器。后台合并需要保留运行时 waitUntil 的调用上下文。
export function createDatabaseAdapter(env, execution) {
    const source = resolveDatabaseBinding(env);
    if (!source) return null;
    if (source.usingKV) return new KVAdapter(source.binding, execution?.waitUntil?.bind(execution));
    return new D1Database(source.binding);
}

export function getDatabase(env, execution) {
    const db = createDatabaseAdapter(env, execution);
    if (!db) {
        throw new Error('Database not configured. Please configure D1 database (env.img_d1) or KV storage (env.img_url).');
    }
    return db;
}

// 备份只导出可恢复的设置，排除会话、旧索引和能从文件记录重新生成的数据。
function isTransientKey(key) {
    return key === 'manage@index' || key === 'manage@indexMeta' ||
        key.startsWith('manage@index_') || key.startsWith('manage@index@') ||
        key.startsWith('manage@session@') || key.startsWith('manage@expiry@') ||
        key.startsWith('manage@migration@');
}

export async function readBackupSettings(db) {
    const prefix = 'manage@';
    const settings = Object.create(null);
    let cursor;
    do {
        const page = await db.list({ prefix, cursor, limit: 1000 });
        for (const item of page.keys) {
            if (isTransientKey(item.name)) continue;
            try {
                // SQL 分页已返回设置值，KV 只返回键名。
                const value = item.value ?? await db.get(item.name);
                if (value == null) continue;
                const name = item.name.slice(prefix.length);
                try {
                    settings[name] = JSON.parse(value);
                } catch {
                    settings[name] = value;
                }
            } catch (error) {
                console.error(`Failed to read value for ${item.name}:`, error);
            }
        }
        cursor = page.cursor;
    } while (cursor);
    return settings;
}
