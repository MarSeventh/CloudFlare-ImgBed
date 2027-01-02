import { fileQueries } from './migrations/v2.8.3_optimize_file_queries.js';
import { fileStatus, uploadIPs } from './migrations/v2.8.3-1_file_status.js';

// 每个版本只登记一次，按发布顺序追加。结构变更和数据任务均可省略。
// SQL 安装版本时写入 database_schema，任务仍按 id 单独保存进度。
export const sqlVersions = [
    {
        version: '2.8.3',
        filename: 'v2.8.3_file_structure.sql',
        tasks: [fileQueries],
    },
    {
        version: '2.8.3-1',
        refreshTriggers: ['apply_file_delta', 'initialize_file_summaries', 'file_summary_before_update', 'file_summary_after_update'],
        tasks: [fileStatus, uploadIPs],
    },
    {
        version: '2.8.3-2',
        filename: 'v2.8.3-2_directory_access.sql',
        refreshTriggers: ['apply_file_delta', 'initialize_file_summaries'],
    },
    {
        version: '2.8.3-3',
        filename: 'v2.8.3-3_channel_time.sql',
    },
];

export const kvVersions = [];

// 仅在核验或提交成功后记录，供同一绑定的状态查询复用。
export const installedVersions = new WeakMap();
