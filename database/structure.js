import { installedVersions, sqlVersions } from './versions.js';

// 部署工具从磁盘读取 SQL。运行时打包需要静态可解析的导入路径。
const scripts = {
    'v2.8.3_file_structure.sql': () => import('./migrations/v2.8.3_file_structure.sql'),
    'v2.8.3-2_directory_access.sql': () => import('./migrations/v2.8.3-2_directory_access.sql'),
    'v2.8.3-3_channel_time.sql': () => import('./migrations/v2.8.3-3_channel_time.sql'),
};
const latestVersion = sqlVersions.at(-1).version;

// init.sql 描述最新结构。旧表上只能自动添加已知兼容的列。
const addColumns = {
    files: {
        tags: 'ALTER TABLE files ADD COLUMN tags TEXT',
    },
    file_directories: {
        blocked_count: 'ALTER TABLE file_directories ADD COLUMN blocked_count INTEGER NOT NULL DEFAULT 0',
    },
    file_summary_state: {
        status_ready: 'ALTER TABLE file_summary_state ADD COLUMN status_ready INTEGER NOT NULL DEFAULT 0',
    },
    file_ips: {
        latest_time: 'ALTER TABLE file_ips ADD COLUMN latest_time INTEGER',
        latest_id: 'ALTER TABLE file_ips ADD COLUMN latest_id TEXT',
    },
};

async function hasCurrentVersion(db) {
    return db.prepare('SELECT 1 FROM database_schema WHERE version = ?').bind(latestVersion).first();
}

// 外层语句从行首开始，触发器内的语句保持缩进，不能按分号切开触发器。
function statements(sql) {
    return sql.replace(/^--.*$/gm, '').trim().split(/\n(?=CREATE |DROP |ALTER |INSERT |UPDATE )/).map(s => s.trim());
}

// Pages 无法运行本地 SQLite，从同一份 DDL 提取表列，跳过表级主键等约束。
export function runtimeObjects(init) {
    return statements(init).filter(sql => sql.startsWith('CREATE ')).map(sql => {
        const [, kind, name] = sql.match(/^CREATE (TABLE|INDEX|VIEW|TRIGGER) IF NOT EXISTS (\w+)/);
        const columns = kind === 'TABLE'
            ? Array.from(sql.matchAll(/[(,]\s*(\w+)\s+(?:TEXT|INTEGER|REAL|BOOLEAN|DATETIME|BLOB|NUMERIC)\b/gi), match => match[1])
            : [];
        return { type: kind.toLowerCase(), name, columns, sql };
    });
}

export async function applySchema(db, objects, readMigration) {
    const { results } = await db.prepare('SELECT type, name FROM sqlite_master').all();
    const existing = new Map(results.map(row => [row.name, row.type]));
    const hasTables = results.some(row => row.type === 'table' && !/^(sqlite_|_cf_)/.test(row.name));
    if (hasTables && !existing.has('files')) {
        throw new Error('Expected an empty database or an existing ImgBed database');
    }

    // 先检查所有表，再执行变更，避免把不兼容的库改到一半。
    const plan = [];
    for (const { type, name, sql, columns } of objects) {
        if (!existing.has(name)) {
            plan.push(sql);
            continue;
        }
        if (existing.get(name) !== type) throw new Error(`Unexpected database object: ${name}`);
        if (!columns.length) continue;

        const info = await db.prepare(`PRAGMA table_info(${name})`).all();
        const present = new Set(info.results.map(column => column.name));
        for (const column of columns) {
            if (present.has(column)) continue;
            const add = addColumns[name]?.[column];
            if (!add) throw new Error(`No compatible migration for ${name}.${column}`);
            plan.push(add);
        }
    }

    const applied = existing.has('database_schema')
        ? (await db.prepare('SELECT version FROM database_schema').all()).results.map(row => row.version)
        : [];
    for (const step of sqlVersions) {
        if (applied.includes(step.version)) continue;
        // CREATE IF NOT EXISTS 不会更新旧定义。仅替换已存在的触发器，定义仍由 init.sql 维护。
        for (const name of step.refreshTriggers ?? []) {
            if (!existing.has(name)) continue;
            const trigger = objects.find(object => object.type === 'trigger' && object.name === name);
            plan.push(`DROP TRIGGER IF EXISTS ${name}`, trigger.sql);
        }
        if (step.filename) {
            const sql = readMigration ? await readMigration(step.filename) : (await scripts[step.filename]()).default;
            plan.push(...statements(sql));
        }
        plan.push(`INSERT OR IGNORE INTO database_schema (version) VALUES ('${step.version}')`);
    }
    // 加列和替换旧触发器必须一起提交，避免远端连接中断时留下无法写入的旧触发器。
    if (plan.length) {
        if (db.batch) {
            await db.batch(plan.map(sql => db.prepare(sql)));
        } else {
            await db.applySchemaBatch(plan);
        }
    }
    installedVersions.set(db, latestVersion);
    return plan.length;
}

export async function ensureRuntimeSchema(db, init, readMigration) {
    if (installedVersions.has(db)) return;
    // 单次主键查询即可确认已部署的结构。远程适配器会隐藏 SQL 错误，先探测表是否存在。
    let current;
    if (db.batch) {
        try {
            current = await hasCurrentVersion(db);
        } catch (error) {
            if (!/no such table: database_schema\b/.test(error.message)) throw error;
        }
    } else if (await db.prepare('PRAGMA table_info(database_schema)').first()) {
        current = await hasCurrentVersion(db);
    }
    if (current) {
        installedVersions.set(db, latestVersion);
        return;
    }
    const objects = runtimeObjects(init);
    try {
        await applySchema(db, objects, readMigration);
    } catch (error) {
        // 多个实例同时首次访问旧库时，另一个实例可能已补列。重新按现有结构生成计划。
        if (!/duplicate column name:/i.test(error.message)) throw error;
        await applySchema(db, objects, readMigration);
    }
}
