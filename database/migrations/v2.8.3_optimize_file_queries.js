// 每批提交后，已补齐的行会自动离开 idx_files_legacy。中断后不必重扫普通文件。
// 只补缺失的查询列，保留原始 metadata 和文件内容。临时分片没有有效上传时间。
const backfill = `
WITH RECURSIVE pending AS MATERIALIZED (
    SELECT id FROM files INDEXED BY idx_files_legacy
    WHERE (timestamp IS NULL OR directory = '' OR (directory IS NULL AND instr(id, '/') > 0))
      AND id NOT GLOB 'manage@*'
      AND coalesce(timestamp, CAST(json_extract(metadata, '$.TimeStamp') AS INTEGER)) > 0
    LIMIT 1000
), paths(id, tail) AS (
    SELECT id, id FROM pending
    UNION ALL
    SELECT id, substr(tail, instr(tail, '/') + 1) FROM paths WHERE instr(tail, '/') > 0
)
UPDATE files AS f SET
    timestamp = coalesce(f.timestamp, CAST(json_extract(f.metadata, '$.TimeStamp') AS INTEGER)),
    directory = coalesce(nullif(f.directory, ''),
                         CASE WHEN f.timestamp IS NULL AND f.directory IS NULL
                              AND json_extract(f.metadata, '$.Directory') LIKE '%/'
                              THEN json_extract(f.metadata, '$.Directory') END,
                         nullif(substr(f.id, 1, length(f.id) - length(paths.tail)), '')),
    file_name = coalesce(f.file_name, json_extract(f.metadata, '$.FileName')),
    file_type = coalesce(f.file_type, json_extract(f.metadata, '$.FileType')),
    file_size = coalesce(f.file_size, json_extract(f.metadata, '$.FileSize')),
    channel = coalesce(f.channel, json_extract(f.metadata, '$.Channel')),
    channel_name = coalesce(f.channel_name, json_extract(f.metadata, '$.ChannelName')),
    list_type = coalesce(f.list_type, json_extract(f.metadata, '$.ListType')),
    label = coalesce(f.label, json_extract(f.metadata, '$.Label')),
    upload_ip = coalesce(f.upload_ip, json_extract(f.metadata, '$.UploadIP')),
    upload_address = coalesce(f.upload_address, json_extract(f.metadata, '$.UploadAddress'))
FROM paths WHERE f.id = paths.id AND instr(paths.tail, '/') = 0
RETURNING 1;
`;

export const fileQueries = {
    id: 'fileQueries',
    version: '2.8.3',
    mode: 'background',
    async run(db) {
        // D1 的 meta.changes 会包含触发器写入，RETURNING 只返回直接更新的文件。
        const { results } = await db.prepare(backfill).all();
        if (results.length) return { processed: results.length, done: false };

        // 最终汇总和启用增量维护由一个原子语句完成。重复执行不会覆盖新统计。
        await db.prepare('INSERT OR IGNORE INTO file_summary_state (ready) VALUES (1)').run();
        return { processed: 0, done: true };
    },
};
