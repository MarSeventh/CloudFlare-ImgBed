// 旧版迁移记录可能只写入了 metadata，查询时优先使用已拆分的列。
export const FILE_TIMESTAMP = "coalesce(timestamp, CAST(json_extract(metadata, '$.TimeStamp') AS INTEGER))";
// 根目录通常存为 NULL。只有早期未拆分字段的记录才需要解析 JSON 来查找目录。
export const FILE_DIRECTORY = "coalesce(directory, CASE WHEN timestamp IS NULL THEN json_extract(metadata, '$.Directory') END, '')";
export const FILE_CHANNEL = "coalesce(channel, json_extract(metadata, '$.Channel'))";
export const FILE_CHANNEL_NAME = "coalesce(channel_name, json_extract(metadata, '$.ChannelName'))";
export const FILE_LIST_TYPE = "coalesce(list_type, json_extract(metadata, '$.ListType'), 'None')";
export const FILE_LABEL = "coalesce(label, json_extract(metadata, '$.Label'), '')";

// 对应 effectiveListType 和 init.sql 中的 file_facts.type。实时统计和筛选共用同一表达式。
export const FILE_STATUS = `CASE WHEN ${FILE_LIST_TYPE} <> 'White' AND ${FILE_LABEL} = 'adult'
    THEN 'Block' ELSE ${FILE_LIST_TYPE} END`;

// 临时分片没有文件时间戳。合法文件的名称和目录也可以用 chunk_ 开头。
export const FILE_WHERE = `id NOT GLOB 'manage@*' AND ${FILE_TIMESTAMP} > 0`;

export function directoryOf({ directory, id }) {
    if (directory) return directory;
    return id ? id.slice(0, id.lastIndexOf('/') + 1) : '';
}
