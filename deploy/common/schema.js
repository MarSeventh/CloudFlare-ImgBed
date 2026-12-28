import { readFile } from 'node:fs/promises';
import { createClient } from '@libsql/client';
import { applySchema } from '../../database/structure.js';
import { runBlockingMigrations } from '../../database/migrate.js';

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
            const create = sql.replace(/^CREATE (TABLE|INDEX|TRIGGER|VIEW) /, 'CREATE $1 IF NOT EXISTS ');
            if (create === sql) throw new Error(`Unsupported schema object: ${name}`);
            const columns = type === 'table'
                ? (await model.execute(`PRAGMA table_info(${name})`)).rows.map(column => column.name)
                : [];
            objects.push({ type, name, sql: create, columns });
        }
        return objects;
    } finally {
        model.close();
    }
}

export async function prepareDatabase(db) {
    const objects = await targetSchema();
    const changes = await applySchema(db, objects, filename => readFile(new URL('migrations/' + filename, schemaUrl), 'utf8'));
    // 部署只推进阻塞任务。未完成时由运行时继续，业务请求在完成前保持暂停。
    const pending = await runBlockingMigrations({ img_d1: db }, 10);
    if (pending) console.warn('Blocking migration pending. Application requests will wait for completion.', pending.status);
    return changes;
}
