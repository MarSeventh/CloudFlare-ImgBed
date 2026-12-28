// 请求额度由同一批文件共享，失败原因只属于当前文件。
export function deleteFailed(options, code) {
    options.failureCode = code;
    return false;
}

export function takeExtraRequest(options) {
    const budget = options.requestBudget;
    if (!budget) return true;
    if (budget.remaining <= 0) return deleteFailed(options, 'BATCH_LIMIT');
    budget.remaining--;
    return true;
}

export function storageFailure(status) {
    if (status === 401 || status === 403) return 'STORAGE_ACCESS';
    if (status === 429) return 'STORAGE_RATE_LIMIT';
    if (status >= 500 || status === 408 || !status) return 'STORAGE_UNAVAILABLE';
    return 'STORAGE_UNCONFIRMED';
}
