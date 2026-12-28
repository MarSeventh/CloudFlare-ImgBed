import { getDatabase } from './databaseAdapter.js';
import { cleanupExpiredFiles } from './fileExpiryService.js';
import { getSubrequestBudget } from './fileExpiryHelpers.js';
import { prepareRuntimeDatabase, runDatabaseMigrations } from '../../database/migrate.js';

// 定时入口不经过 HTTP 中间件。先清理到期文件，本轮产生的删除操作也能参与索引合并。
export async function runMaintenanceJob(env, runtime, options = {}) {
    const context = { env: { ...env, SERVER_RUNTIME: runtime } };
    const result = {};
    const errors = [];
    const pending = await prepareRuntimeDatabase(context.env);
    if (pending) return { database: pending };
    try {
        const migration = await runDatabaseMigrations(context.env, { maxBatches: 10 });
        if (migration.status !== 'ready') result.database = migration;
    } catch (error) {
        errors.push(error);
    }
    try {
        result.expiry = await cleanupExpiredFiles(context, options);
    } catch (error) {
        errors.push(error);
    }

    const { index } = getDatabase(context.env);
    if (index) {
        // 为清理和其他内部调用预留额度，索引维护还会按实际读写次数限制每一批。
        const budget = 1000 - getSubrequestBudget(env) - 100;
        if (budget > 0) {
            try {
                result.index = await index.maintain({ budget, scheduled: true });
            } catch (error) {
                errors.push(error);
            }
        }
    }

    if (errors.length) throw new AggregateError(errors, 'Scheduled maintenance failed');
    return result;
}
