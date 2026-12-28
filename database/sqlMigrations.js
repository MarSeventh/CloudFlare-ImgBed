// SQL 使用原子条件写入领取任务。过期的执行者不能覆盖新执行者的进度。
export function sqlMigrationStore(db) {
    return {
        async read(id) {
            const row = await db.prepare('SELECT state FROM database_migrations WHERE id = ?').bind(id).first();
            return row ? JSON.parse(row.state) : null;
        },
        async claim(id, previous, next) {
            const state = JSON.stringify(next);
            const statement = previous
                ? db.prepare('UPDATE database_migrations SET state = ? WHERE id = ? AND state = ?')
                    .bind(state, id, JSON.stringify(previous))
                : db.prepare('INSERT OR IGNORE INTO database_migrations (id, state) VALUES (?, ?)').bind(id, state);
            return (await statement.run()).meta.changes === 1;
        },
        async save(id, owner, next) {
            const result = await db.prepare(`
                UPDATE database_migrations SET state = ?
                WHERE id = ? AND json_extract(state, '$.owner') = ?
            `).bind(JSON.stringify(next), id, owner).run();
            return result.meta.changes === 1;
        },
    };
}
