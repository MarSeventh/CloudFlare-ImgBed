import { resolveDatabaseBinding } from './binding.js';
import { installedVersions, kvVersions, sqlVersions } from './versions.js';
import { kvMigrationStore } from './kvMigrations.js';
import { sqlMigrationStore } from './sqlMigrations.js';
import { databaseFailure } from '../functions/utils/database/errors.js';

const sqlPlan = migrationPlan(sqlVersions);
const kvPlan = migrationPlan(kvVersions);
const leaseMs = 120_000;
const retryDelays = [30_000, 120_000, 600_000];
const completed = new WeakSet();
const blockingComplete = new WeakSet();
const active = new WeakSet();
// 配额用尽时连迁移进度也可能无法写入。短暂暂停当前实例，避免每次访问都重试。
const unavailable = new WeakMap();

// 版本按登记顺序安装。阻塞任务先执行，组内保留原顺序，检查点继承任务所属的版本。
export function migrationPlan(versions) {
    const blocking = [];
    const background = [];
    const ids = new Set();
    const seenVersions = new Set();
    for (const { version, tasks = [] } of versions) {
        if (seenVersions.has(version)) throw new Error(`Duplicate database version: ${version}`);
        seenVersions.add(version);
        for (const task of tasks) {
            if (ids.has(task.id)) throw new Error(`Duplicate migration id: ${task.id}`);
            ids.add(task.id);
            if (task.mode === 'blocking') blocking.push({ ...task, version });
            else if (task.mode === 'background') background.push({ ...task, version });
            else throw new Error(`Unknown migration mode: ${task.id}`);
        }
    }
    return { blocking, tasks: [...blocking, ...background], targetVersion: versions.at(-1)?.version ?? null };
}

function database(env) {
    const source = resolveDatabaseBinding(env);
    if (!source) throw new Error('Database not configured');
    const { binding, usingKV, type } = source;
    if (usingKV) return { binding, type, ...kvPlan, store: kvMigrationStore(binding) };
    // SQL 的版本由安装记录决定，后台任务完成、失败或重试都不会改变它。
    const installedVersion = installedVersions.get(binding) ?? null;
    return { binding, type, ...sqlPlan, installedVersion, store: sqlMigrationStore(binding) };
}

function failureCode(error) {
    const code = databaseFailure(error, 'migration');
    if (code.startsWith('D1_') || code === 'DATABASE_RATE_LIMIT') return 'quota';
    if (/unavailable|timeout|network|connection/i.test(error.message)) return 'unavailable';
    return 'migration';
}

// 只向管理端返回可展示的字段。游标、租约以及底层错误都留在服务端。
function statusOf(type, version, task, state) {
    let status = state?.status ?? 'pending';
    if (status === 'running' && Date.now() - state.updatedAt >= leaseMs) status = 'pending';
    return {
        type, version, status, task: task.id, mode: task.mode, processed: state?.processed ?? 0,
        error: state?.error ?? null, retryAt: state?.retryAt ?? null,
    };
}

function readyStatus({ type, tasks, targetVersion, installedVersion }) {
    const version = installedVersion === undefined ? targetVersion ?? tasks.at(-1)?.version ?? null : installedVersion;
    return {
        type, version, status: 'ready',
        task: null, processed: 0, error: null, retryAt: null,
    };
}

async function nextTask({ tasks, store, type, installedVersion }) {
    let version = installedVersion ?? null;
    for (const task of tasks) {
        const state = await store.read(task.id);
        if (state?.status !== 'ready') return { task, state, info: statusOf(type, version, task, state) };
        // KV 没有安装记录，沿用已完成任务的版本。
        if (installedVersion === undefined) version = state.version ?? task.version;
    }
    return null;
}

async function currentStatus(db) {
    if (completed.has(db.binding)) return readyStatus(db);
    const paused = unavailable.get(db.binding);
    if (paused?.retryAt > Date.now()) return paused;
    try {
        const next = await nextTask(db);
        return next?.info ?? readyStatus(db);
    } catch (error) {
        return pauseMigration(db, error);
    }
}

export function databaseStatus(env) {
    return currentStatus(database(env));
}

function pauseMigration(db, error) {
    const info = {
        type: db.type, version: db.installedVersion ?? null, status: 'retrying', task: null, processed: 0,
        error: failureCode(error), retryAt: Date.now() + retryDelays[0],
    };
    unavailable.set(db.binding, info);
    return info;
}

function failedBatch(current, error) {
    const attempts = current.attempts + 1;
    const delay = retryDelays[attempts - 1];
    const updatedAt = Date.now();
    return {
        ...current, owner: null, attempts, updatedAt, error: failureCode(error),
        status: delay ? 'retrying' : 'failed', retryAt: delay ? updatedAt + delay : null,
    };
}

// 一次只领取一批。SQL 按旧进度原子更新，KV 使用独立租约并为单键限频留出间隔。
export async function runMigrationBatches(db, { maxBatches, retry = false }) {
    const { binding, store } = db;
    const limit = Math.min(maxBatches, store.maxBatches ?? Infinity);
    let next = await nextTask(db);
    for (let i = 0; i < limit && next; i++) {
        const { task, state, info } = next;
        if (info.status === 'running') break;
        if (!retry && (info.status === 'failed' || info.retryAt > Date.now())) break;
        if (store.minBatchInterval && state && Date.now() - state.updatedAt < store.minBatchInterval) break;
        const claim = {
            version: task.version, status: 'running', owner: crypto.randomUUID(), updatedAt: Date.now(),
            cursor: state?.cursor ?? null, processed: info.processed,
            attempts: retry ? 0 : state?.attempts ?? 0,
        };
        retry = false;
        if (!await store.claim(task.id, state, claim)) {
            next = await nextTask(db);
            break;
        }
        let result;
        try {
            const { processed, done, cursor } = await task.run(binding, claim.cursor);
            result = {
                version: task.version, status: done ? 'ready' : 'pending', owner: null, updatedAt: Date.now(),
                processed: claim.processed + processed, cursor: cursor ?? null, attempts: 0,
            };
        } catch (error) {
            result = failedBatch(claim, error);
        }
        if (!await store.save(task.id, claim.owner, result)) {
            next = await nextTask(db);
            break;
        }
        if (result.status === 'ready') {
            next = await nextTask(db);
        } else {
            next = { task, state: result, info: statusOf(db.type, info.version, task, result) };
        }
        if (result.error) break;
        if (next && typeof binding.yieldAfterBatch === 'function') await binding.yieldAfterBatch();
    }
    return next?.info ?? readyStatus(db);
}

async function execute(db, options) {
    const { binding, tasks } = db;
    if (!tasks.length || completed.has(binding)) return readyStatus(db);
    const paused = unavailable.get(binding);
    if (!options.retry && paused?.retryAt > Date.now()) return paused;
    if (active.has(binding)) return currentStatus(db);
    active.add(binding);
    try {
        const info = await runMigrationBatches(db, options);
        unavailable.delete(binding);
        return info;
    } catch (error) {
        return pauseMigration(db, error);
    } finally {
        active.delete(binding);
    }
}

export async function runDatabaseMigrations(env, options = {}) {
    const db = database(env);
    const maxBatches = db.binding.migrationBatchLimit ?? 3;
    const info = await execute(db, { maxBatches, ...options });
    if (info.status === 'ready') completed.add(db.binding);
    return info;
}

// 没有阻塞任务的版本不增加请求读写。完成阻塞任务不能误标后台任务为完成。
export function needsBlockingCheck(env) {
    const source = resolveDatabaseBinding(env);
    if (!source) return false;
    const { binding, usingKV } = source;
    const plan = usingKV ? kvPlan : sqlPlan;
    return plan.blocking.length > 0 && !blockingComplete.has(binding) && !completed.has(binding);
}

export async function runBlockingMigrations(env, maxBatches = 1) {
    if (!needsBlockingCheck(env)) return null;
    const db = database(env);
    const info = await execute({ ...db, tasks: db.blocking }, { maxBatches });
    if (info.status !== 'ready') return info;
    blockingComplete.add(db.binding);
    return null;
}

export async function prepareRuntimeDatabase(env) {
    const source = resolveDatabaseBinding(env);
    if (!source) return null;
    if (!source.usingKV && !source.binding.schemaAtStartup) {
        // Pages 优先加载构建时内联 SQL 的 runtimeSchema.js，其余平台使用目录入口。
        const { prepareRuntimeSchema } = await import('./runtimeSchema');
        await prepareRuntimeSchema(source.binding);
    }
    return runBlockingMigrations(env);
}

// 由调用方把实际启动的任务交给运行时，已完成或暂停的任务不占用后台执行额度。
export function startBackgroundMigrations(env) {
    const { binding, tasks } = database(env);
    if (!tasks.length || completed.has(binding) || active.has(binding) || unavailable.get(binding)?.retryAt > Date.now()) return;
    return runDatabaseMigrations(env);
}
