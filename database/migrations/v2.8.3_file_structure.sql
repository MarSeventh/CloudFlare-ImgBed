-- 新的 IP 复合索引已建立。文件类型、标签和排序查询不再使用这些单列索引。
DROP INDEX IF EXISTS idx_files_file_type;
DROP INDEX IF EXISTS idx_files_upload_ip;
DROP INDEX IF EXISTS idx_files_created_at;
DROP INDEX IF EXISTS idx_files_tags;
