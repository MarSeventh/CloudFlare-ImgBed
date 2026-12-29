import { readFile } from 'node:fs/promises';
import { SqliteD1 } from '../../deploy/server/sqliteD1.js';
import { getDatabase } from '../../functions/utils/databaseAdapter.js';

// Run the real deployment SQL behind the D1 HTTP response used by Workers and Makers.
export function d1Response(sqlite, payload) {
    const result = (payload.batch ?? [payload]).map(({ sql, params = [] }) => {
        const statement = sqlite.db.prepare(sql);
        const results = statement.reader ? statement.all(...params) : [];
        const meta = statement.reader ? { changes: 0 } : statement.run(...params);
        return { success: true, results, meta };
    });
    return Response.json({ success: true, result });
}

// Use the real D1 adapter on the SQLite shim that the Docker deployment runs on,
// with the schema from init.sql.
export async function sqliteDatabase() {
    const sqlite = new SqliteD1(':memory:');
    sqlite.exec(await readFile('database/init.sql', 'utf8'));
    return { sqlite, db: getDatabase({ img_d1: sqlite }) };
}
