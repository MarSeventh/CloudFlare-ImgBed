import { readFile } from 'node:fs/promises';
import { createClient } from '@libsql/client';

const schemaUrl = new URL('../../database/init.sql', import.meta.url);
const schemaQuery = "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid";

// Workers 和 Makers 部署时用 SQLite 解析 init.sql，保留触发器和表达式索引的完整定义。
async function targetSchema() {
    const model = createClient({ url: ':memory:' });
    try {
        await model.executeMultiple(await readFile(schemaUrl, 'utf8'));
        const { rows } = await model.execute(schemaQuery);
        const objects = [];
        for (const { type, name, sql } of rows) {
            const create = sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /, 'CREATE $1 IF NOT EXISTS ');
            if (create === sql) throw new Error(`Unsupported schema object: ${name}`);
            const columns = type === 'table'
                ? (await model.execute(`PRAGMA table_info(${name})`)).rows
                : [];
            objects.push({ type, name, sql: create, columns });
        }
        return objects;
    } finally {
        model.close();
    }
}

// 仅自动补充已确认兼容旧实例的列。v2.7.9 和 v2.8.0 新增的索引已包含在 init.sql 中。
// 不重放历史脚本中的 DROP 和 DELETE，旧实例可能仍在使用旧索引。
const addColumns = new Map([
    ['files.tags', 'ALTER TABLE files ADD COLUMN tags TEXT'],
]);

export async function prepareDatabase(db) {
    const objects = await targetSchema();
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
            plan.push({ name, sql });
            continue;
        }
        if (existing.get(name) !== type) throw new Error(`Unexpected database object: ${name}`);
        if (type !== 'table') continue;

        const info = await db.prepare(`PRAGMA table_info(${name})`).all();
        const present = new Set(info.results.map(column => column.name));
        for (const column of columns) {
            if (present.has(column.name)) continue;
            const key = `${name}.${column.name}`;
            const migration = addColumns.get(key);
            if (!migration) throw new Error(`No compatible migration for ${key}`);
            plan.push({ name: key, sql: migration });
        }
    }

    for (const step of plan) {
        try {
            await db.prepare(step.sql).run();
        } catch {
            throw new Error(`Unable to update ${step.name}. Check the schema and database permissions.`);
        }
    }
    return plan.length;
}
