import { prepareRuntimeSchema } from './runtimeSchema/index.js';
import cleanupLegacyIndex from './migrations/v2.8.0_use_native_file_indexes.sql';

// 本地 SQLite 不与旧版边缘实例共用数据库，可以在启动时安全清理历史快照。
// 远程 D1 必须等所有实例完成升级，仍由管理员单独执行该脚本。
export async function prepareSQLite(db) {
    await prepareRuntimeSchema(db);
    db.exec(cleanupLegacyIndex);
}
