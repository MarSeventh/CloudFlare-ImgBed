// 管理端按实际访问状态统计，白名单优先于审核标签。原始 ListType 仍可单独筛选。
export function effectiveListType(metadata) {
    if (metadata.ListType === 'White') return 'White';
    if (metadata.Label === 'adult') return 'Block';
    return metadata.ListType || 'None';
}
