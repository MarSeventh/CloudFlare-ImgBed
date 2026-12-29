// fileQueries 已初始化 file_activity。重试时保留已同步的计数。
export const fileStatus = {
    id: 'fileStatus',
    version: '2.8.3-1',
    mode: 'background',
    async run(db) {
        await db.prepare('UPDATE file_summary_state SET status_ready = 1 WHERE ready = 1 AND status_ready = 0').run();
        return { processed: 0, done: true };
    },
};

// 已有 IP 只需补齐排序字段。正常写入自动更新这两个字段，重试时已处理的 IP 会跳过。
export const uploadIPs = {
    id: 'uploadIPs',
    version: '2.8.3-1',
    mode: 'background',
    async run(db) {
        const batchSize = 500;
        const { results } = await db.prepare(`
            UPDATE file_ips SET (latest_time, latest_id) = (
                SELECT uploaded, id FROM file_ip_uploads
                WHERE ip = +file_ips.ip ORDER BY uploaded DESC, id LIMIT 1
            )
            WHERE ip IN (SELECT ip FROM file_ips WHERE latest_id IS NULL LIMIT ?)
            RETURNING CASE WHEN latest_id IS NULL THEN ip END AS missing
        `).bind(batchSize).all();
        // 旧统计若有已无对应文件的 IP，清除空分组，避免下一批重复认领。
        const missing = results.filter(row => row.missing !== null).map(row => row.missing);
        if (missing.length) {
            await db.prepare(`
                DELETE FROM file_ips WHERE latest_id IS NULL AND ip IN (SELECT value FROM json_each(?))
            `).bind(JSON.stringify(missing)).run();
        }
        return { processed: results.length, done: results.length < batchSize };
    },
};
