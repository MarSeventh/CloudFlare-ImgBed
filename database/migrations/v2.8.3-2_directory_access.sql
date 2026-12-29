-- 新列默认为 0。沿 idx_files_blocked_directory 回填，跳过 file_facts.folder 为空的旧记录。
-- 未初始化的库由 initialize_file_summaries 建立汇总。
UPDATE file_directories SET blocked_count = blocked.total
FROM (
    SELECT coalesce(directory, '') AS folder, count(*) AS total FROM files
    WHERE EXISTS (SELECT 1 FROM file_summary_state WHERE ready = 1)
      AND timestamp > 0 AND id NOT GLOB 'manage@*'
      AND directory IS NOT '' AND (directory IS NOT NULL OR instr(id, '/') = 0)
      AND CASE WHEN coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') <> 'White'
                AND coalesce(label, json_extract(metadata, '$.Label'), '') = 'adult'
               THEN 'Block' ELSE coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') END = 'Block'
    GROUP BY directory
) AS blocked
WHERE directory = blocked.folder;
