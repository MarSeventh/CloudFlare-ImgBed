-- CloudFlare ImgBed D1 Database Initialization Script
-- 这个脚本用于初始化D1数据库

-- 删除已存在的表（如果需要重新初始化）
-- 注意：在生产环境中使用时请谨慎
-- DROP TABLE IF EXISTS files;
-- DROP TABLE IF EXISTS settings;
-- DROP TABLE IF EXISTS other_data;

-- 执行主要的数据库架构创建

CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    value TEXT,
    metadata TEXT NOT NULL,
    file_name TEXT,
    file_type TEXT,
    file_size TEXT,
    upload_ip TEXT,
    upload_address TEXT,
    list_type TEXT,
    timestamp INTEGER,
    label TEXT,
    directory TEXT,
    channel TEXT,
    channel_name TEXT,
    tg_file_id TEXT,
    tg_chat_id TEXT,
    tg_bot_token TEXT,
    is_chunked BOOLEAN DEFAULT FALSE,
    tags TEXT, 
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    category TEXT,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS other_data (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    type TEXT,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_files_timestamp_id ON files(timestamp DESC, id);
CREATE INDEX IF NOT EXISTS idx_files_directory_timestamp_id ON files(directory, timestamp DESC, id);
-- 渠道筛选和旧记录使用相同的字段表达式，单渠道可直接按上传顺序翻页。
CREATE INDEX IF NOT EXISTS idx_files_channel_time ON files(
    coalesce(channel, json_extract(metadata, '$.Channel')),
    coalesce(channel_name, json_extract(metadata, '$.ChannelName')),
    timestamp DESC, id
);
-- 文件有效期：只索引设置了 ExpiresAt 的文件
CREATE INDEX IF NOT EXISTS idx_files_expires ON files(json_extract(metadata, '$.ExpiresAt'))
    WHERE json_extract(metadata, '$.ExpiresAt') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_settings_category ON settings(category);

CREATE INDEX IF NOT EXISTS idx_other_data_type ON other_data(type);

CREATE TRIGGER IF NOT EXISTS update_files_updated_at 
    AFTER UPDATE ON files
    BEGIN
        UPDATE files SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END;

CREATE TRIGGER IF NOT EXISTS update_settings_updated_at 
    AFTER UPDATE ON settings
    BEGIN
        UPDATE settings SET updated_at = CURRENT_TIMESTAMP WHERE key = NEW.key;
    END;

CREATE TRIGGER IF NOT EXISTS update_other_data_updated_at 
    AFTER UPDATE ON other_data
    BEGIN
        UPDATE other_data SET updated_at = CURRENT_TIMESTAMP WHERE key = NEW.key;
    END;

-- 文件统计可以从 files 重建。目录按直接所属目录计数，时间按 UTC 15 分钟聚合，
-- 兼容半小时、45 分钟时区。渠道用量单独维护，上传时不需要遍历历史时间段。
CREATE TABLE IF NOT EXISTS file_directories (
    directory TEXT PRIMARY KEY, count INTEGER NOT NULL, blocked_count INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file_activity (
    slot INTEGER, kind TEXT, name TEXT, type TEXT, count INTEGER NOT NULL,
    PRIMARY KEY (slot, kind, name, type)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file_usage (
    kind TEXT, name TEXT, count INTEGER NOT NULL, usedMB REAL NOT NULL,
    PRIMARY KEY (kind, name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file_ips (
    ip TEXT PRIMARY KEY, count INTEGER NOT NULL, latest_time INTEGER, latest_id TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_file_ips_rank ON file_ips(count DESC, latest_time DESC, latest_id);
-- 只有升级前的 IP 缺少最新文件，后台每次从这个索引取一批。
CREATE INDEX IF NOT EXISTS idx_file_ips_pending ON file_ips(ip) WHERE latest_id IS NULL;
CREATE TABLE IF NOT EXISTS file_summary_state (
    ready INTEGER PRIMARY KEY, status_ready INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS file_status_counts (
    type TEXT PRIMARY KEY, count INTEGER NOT NULL
) WITHOUT ROWID;
-- 结构版本与后台数据任务独立记录。结构变更全部成功后才写入版本。
CREATE TABLE IF NOT EXISTS database_schema (version TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS database_migrations (id TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;

-- 只索引已屏蔽文件。与 file_facts.type、FILE_STATUS 对齐，正常上传不写这两个索引。
CREATE INDEX IF NOT EXISTS idx_files_blocked_time ON files(timestamp DESC, id)
    WHERE CASE WHEN coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') <> 'White'
               AND coalesce(label, json_extract(metadata, '$.Label'), '') = 'adult'
          THEN 'Block' ELSE coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') END = 'Block';
CREATE INDEX IF NOT EXISTS idx_files_blocked_directory ON files(directory, timestamp DESC, id)
    WHERE CASE WHEN coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') <> 'White'
               AND coalesce(label, json_extract(metadata, '$.Label'), '') = 'adult'
          THEN 'Block' ELSE coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') END = 'Block';

-- 单独定位缺少时间或目录列的旧记录。上传分片没有时间戳，不参与统计。
CREATE INDEX IF NOT EXISTS idx_files_legacy ON files(id)
    WHERE timestamp IS NULL OR directory = '' OR (directory IS NULL AND instr(id, '/') > 0);
CREATE INDEX IF NOT EXISTS idx_files_ip_recent ON files(
    coalesce(upload_ip, json_extract(metadata, '$.UploadIP')),
    coalesce(timestamp, CAST(json_extract(metadata, '$.TimeStamp') AS INTEGER)) DESC, id
) WHERE coalesce(upload_ip, json_extract(metadata, '$.UploadIP')) <> '';

-- 保持与 idx_files_ip_recent 相同的表达式，增量维护与旧库回填均只需定位每个 IP 的第一条。
CREATE VIEW IF NOT EXISTS file_ip_uploads AS
SELECT id, coalesce(upload_ip, json_extract(metadata, '$.UploadIP')) AS ip,
       coalesce(timestamp, CAST(json_extract(metadata, '$.TimeStamp') AS INTEGER)) AS uploaded
FROM files WHERE id NOT GLOB 'manage@*'
    AND coalesce(timestamp, CAST(json_extract(metadata, '$.TimeStamp') AS INTEGER)) > 0
    AND coalesce(upload_ip, json_extract(metadata, '$.UploadIP')) <> '';

-- 回填和增量写入共用同一套字段规则。目录缺失的旧路径由读取端按 id 补全。
CREATE VIEW IF NOT EXISTS file_facts AS
SELECT id,
       CASE WHEN timestamp IS NULL OR directory = '' OR (directory IS NULL AND instr(id, '/') > 0)
            THEN NULL ELSE coalesce(directory, '') END AS folder,
       CAST(uploaded / 900000 AS INTEGER) * 900000 AS slot,
       kind, name, CASE WHEN listType <> 'White' AND rating = 'adult' THEN 'Block' ELSE listType END AS type,
       sizeMB, ip
FROM (
    SELECT id, directory, timestamp,
           coalesce(timestamp, CAST(json_extract(metadata, '$.TimeStamp') AS INTEGER)) AS uploaded,
           coalesce(channel, json_extract(metadata, '$.Channel'), '') AS kind,
           coalesce(channel_name, json_extract(metadata, '$.ChannelName'), '') AS name,
           coalesce(list_type, json_extract(metadata, '$.ListType'), 'None') AS listType,
           coalesce(label, json_extract(metadata, '$.Label'), '') AS rating,
           coalesce(CAST(json_extract(metadata, '$.FileSizeBytes') AS REAL) / 1048576,
                    CAST(coalesce(file_size, json_extract(metadata, '$.FileSize'), 0) AS REAL)) AS sizeMB,
           coalesce(upload_ip, json_extract(metadata, '$.UploadIP'), '') AS ip
    FROM files WHERE id NOT GLOB 'manage@*'
) WHERE uploaded > 0;

-- 通过视图复用增减逻辑，不落地变更日志。文件和统计在同一个 SQL 语句内生效。
CREATE VIEW IF NOT EXISTS file_delta AS SELECT 1 AS delta, *, 1 AS all_changed, 0 AS path_changed, 0 AS channel_changed,
       0 AS type_changed, 0 AS size_changed, 0 AS ip_changed FROM file_facts;
-- 文件总数按渠道汇总。只维护非默认状态，普通上传、删除和移动无需额外写入。
CREATE TRIGGER IF NOT EXISTS apply_file_status_delta INSTEAD OF INSERT ON file_delta
WHEN (NEW.all_changed OR NEW.type_changed) AND NEW.type NOT IN ('', 'None')
    AND EXISTS (SELECT 1 FROM file_summary_state WHERE ready = 1 AND status_ready = 1)
BEGIN
    INSERT INTO file_status_counts (type, count) VALUES (NEW.type, NEW.delta)
    ON CONFLICT(type) DO UPDATE SET count = count + NEW.delta;
    DELETE FROM file_status_counts WHERE NEW.delta < 0 AND type = NEW.type AND count = 0;
END;
CREATE TRIGGER IF NOT EXISTS apply_file_delta INSTEAD OF INSERT ON file_delta
BEGIN
    -- 路径变化时同时维护总数和屏蔽数。仅审核状态变化时不改总数。
    INSERT INTO file_directories (directory, count, blocked_count)
    SELECT NEW.folder, NEW.delta, CASE WHEN NEW.type = 'Block' THEN NEW.delta ELSE 0 END
    WHERE NEW.folder IS NOT NULL AND (NEW.all_changed OR NEW.path_changed)
    ON CONFLICT(directory) DO UPDATE SET count = count + excluded.count,
        blocked_count = blocked_count + excluded.blocked_count;
    UPDATE file_directories SET blocked_count = blocked_count + NEW.delta
    WHERE NEW.type_changed AND NOT (NEW.all_changed OR NEW.path_changed)
        AND NEW.type = 'Block' AND directory = NEW.folder;
    INSERT INTO file_usage SELECT NEW.kind, NEW.name, NEW.delta, NEW.sizeMB * NEW.delta
    WHERE NEW.all_changed OR NEW.channel_changed OR NEW.size_changed
    ON CONFLICT(kind, name) DO UPDATE SET count = count + NEW.delta, usedMB = usedMB + excluded.usedMB;
    INSERT INTO file_activity SELECT NEW.slot, NEW.kind, NEW.name, NEW.type, NEW.delta
    WHERE NEW.all_changed OR NEW.channel_changed OR NEW.type_changed
    ON CONFLICT(slot, kind, name, type) DO UPDATE SET count = count + NEW.delta;

    DELETE FROM file_directories WHERE NEW.delta < 0 AND directory = NEW.folder AND count = 0;
    DELETE FROM file_usage WHERE NEW.delta < 0 AND kind = NEW.kind AND name = NEW.name AND count = 0;
    DELETE FROM file_activity WHERE NEW.delta < 0 AND slot = NEW.slot AND kind = NEW.kind
        AND name = NEW.name AND type = NEW.type AND count = 0;
END;
CREATE TRIGGER IF NOT EXISTS apply_file_ip_delta INSTEAD OF INSERT ON file_delta
WHEN NEW.ip <> '' AND (NEW.all_changed OR NEW.ip_changed)
BEGIN
    -- 扣减发生在文件删除或修改前，查找最新记录时排除原文件。最后一条移除后 SELECT 为空。
    DELETE FROM file_ips WHERE NEW.delta < 0 AND ip = NEW.ip AND count = 1;
    INSERT INTO file_ips (ip, count, latest_time, latest_id)
    SELECT NEW.ip, 1, uploaded, id FROM file_ip_uploads
    WHERE ip = +NEW.ip AND (NEW.delta > 0 OR id <> NEW.id)
    ORDER BY uploaded DESC, id LIMIT 1
    ON CONFLICT(ip) DO UPDATE SET count = count + NEW.delta,
        latest_time = excluded.latest_time, latest_id = excluded.latest_id;
END;

-- 首次汇总前，查询仍读取 files。回填期间无需对尚未启用的统计表逐条增减。
CREATE TRIGGER IF NOT EXISTS file_summary_insert AFTER INSERT ON files
WHEN EXISTS (SELECT 1 FROM file_summary_state WHERE ready = 1)
BEGIN
    INSERT INTO file_delta SELECT 1, *, 1, 0, 0, 0, 0, 0 FROM file_facts WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS file_summary_delete BEFORE DELETE ON files
WHEN EXISTS (SELECT 1 FROM file_summary_state WHERE ready = 1)
BEGIN
    INSERT INTO file_delta SELECT -1, *, 1, 0, 0, 0, 0, 0 FROM file_facts WHERE id = OLD.id;
END;

-- 更新前扣除旧分组，更新后计入新分组。两次使用相同的变化判断，标签和描述不改统计。
CREATE TRIGGER IF NOT EXISTS file_summary_before_update
BEFORE UPDATE OF id, directory, timestamp, channel, channel_name, list_type, label, file_size, upload_ip, metadata ON files
WHEN EXISTS (SELECT 1 FROM file_summary_state WHERE ready = 1)
BEGIN
    INSERT INTO file_delta SELECT -1, *,
        OLD.timestamp IS NULL OR OLD.timestamp IS NOT NEW.timestamp OR OLD.id GLOB 'manage@*' OR NEW.id GLOB 'manage@*',
        OLD.directory IS NOT NEW.directory OR OLD.id <> NEW.id,
        (OLD.channel, OLD.channel_name) IS NOT (NEW.channel, NEW.channel_name)
            OR json_extract(OLD.metadata, '$.Channel', '$.ChannelName') IS NOT json_extract(NEW.metadata, '$.Channel', '$.ChannelName'),
        (OLD.label, OLD.list_type) IS NOT (NEW.label, NEW.list_type)
            OR json_extract(OLD.metadata, '$.Label', '$.ListType') IS NOT json_extract(NEW.metadata, '$.Label', '$.ListType'),
        OLD.file_size IS NOT NEW.file_size
            OR json_extract(OLD.metadata, '$.FileSizeBytes', '$.FileSize') IS NOT json_extract(NEW.metadata, '$.FileSizeBytes', '$.FileSize'),
        OLD.id <> NEW.id OR coalesce(OLD.upload_ip, json_extract(OLD.metadata, '$.UploadIP')) IS NOT coalesce(NEW.upload_ip, json_extract(NEW.metadata, '$.UploadIP'))
    FROM file_facts WHERE id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS file_summary_after_update
AFTER UPDATE OF id, directory, timestamp, channel, channel_name, list_type, label, file_size, upload_ip, metadata ON files
WHEN EXISTS (SELECT 1 FROM file_summary_state WHERE ready = 1)
BEGIN
    INSERT INTO file_delta SELECT 1, *,
        OLD.timestamp IS NULL OR OLD.timestamp IS NOT NEW.timestamp OR OLD.id GLOB 'manage@*' OR NEW.id GLOB 'manage@*',
        OLD.directory IS NOT NEW.directory OR OLD.id <> NEW.id,
        (OLD.channel, OLD.channel_name) IS NOT (NEW.channel, NEW.channel_name)
            OR json_extract(OLD.metadata, '$.Channel', '$.ChannelName') IS NOT json_extract(NEW.metadata, '$.Channel', '$.ChannelName'),
        (OLD.label, OLD.list_type) IS NOT (NEW.label, NEW.list_type)
            OR json_extract(OLD.metadata, '$.Label', '$.ListType') IS NOT json_extract(NEW.metadata, '$.Label', '$.ListType'),
        OLD.file_size IS NOT NEW.file_size
            OR json_extract(OLD.metadata, '$.FileSizeBytes', '$.FileSize') IS NOT json_extract(NEW.metadata, '$.FileSizeBytes', '$.FileSize'),
        OLD.id <> NEW.id OR coalesce(OLD.upload_ip, json_extract(OLD.metadata, '$.UploadIP')) IS NOT coalesce(NEW.upload_ip, json_extract(NEW.metadata, '$.UploadIP'))
    FROM file_facts WHERE id = NEW.id;
END;

-- 在一次原子写入中初始化汇总。重复部署只检查标记，失败时可重新执行。
CREATE TRIGGER IF NOT EXISTS initialize_file_summaries AFTER INSERT ON file_summary_state
BEGIN
    DELETE FROM file_directories;
    DELETE FROM file_activity;
    DELETE FROM file_usage;
    DELETE FROM file_ips;
    INSERT INTO file_directories (directory, count, blocked_count)
    SELECT folder, count(*), sum(type = 'Block') FROM file_facts
        WHERE folder IS NOT NULL GROUP BY folder;
    INSERT INTO file_activity SELECT slot, kind, name, type, count(*) FROM file_facts
        GROUP BY slot, kind, name, type;
    INSERT INTO file_usage SELECT kind, name, count(*), sum(sizeMB) FROM file_facts GROUP BY kind, name;
    INSERT INTO file_ips (ip, count, latest_time, latest_id)
    SELECT ip, total, uploaded, id FROM (
        SELECT *, count(*) OVER by_ip AS total, row_number() OVER by_ip AS position
        FROM file_ip_uploads
        WINDOW by_ip AS (PARTITION BY ip ORDER BY uploaded DESC, id
            ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    ) WHERE position = 1;
END;
-- 从已有的时间段汇总初始化状态计数，和启用增量维护在同一条语句中提交。
CREATE TRIGGER IF NOT EXISTS initialize_file_status AFTER UPDATE OF status_ready ON file_summary_state
WHEN NEW.status_ready = 1 AND OLD.status_ready = 0
BEGIN
    DELETE FROM file_status_counts;
    INSERT INTO file_status_counts SELECT type, sum(count) FROM file_activity
        WHERE type NOT IN ('', 'None') GROUP BY type;
END;
-- 直接用本脚本初始化时生成统计。自动部署仅应用上面的结构，汇总由运行时任务触发。
INSERT OR IGNORE INTO file_summary_state (ready) VALUES (1);
UPDATE file_summary_state SET status_ready = 1 WHERE ready = 1 AND status_ready = 0;

