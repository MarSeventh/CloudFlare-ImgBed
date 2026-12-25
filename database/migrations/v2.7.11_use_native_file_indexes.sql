-- D1 请在所有使用此数据库的实例都升级后执行。Node / Docker 启动时自动执行。
-- 文件列表直接查询 files 表，同一时间上传的文件按 ID 排序。
CREATE INDEX IF NOT EXISTS idx_files_timestamp_id ON files(timestamp DESC, id);
CREATE INDEX IF NOT EXISTS idx_files_directory_timestamp_id ON files(directory, timestamp DESC, id);

DROP INDEX IF EXISTS idx_files_timestamp;
DROP INDEX IF EXISTS idx_files_directory;

-- 旧版分块的键由 manage@index_ 和数字编号组成。
DELETE FROM settings
WHERE key IN ('manage@index', 'manage@indexMeta', 'manage@index@meta')
   OR key GLOB 'manage@index@operation_*'
   OR (key GLOB 'manage@index_[0-9]*' AND key NOT GLOB 'manage@index_*[^0-9]*');

DROP TABLE IF EXISTS index_operations;
DROP TABLE IF EXISTS index_metadata;
