// 只在数据库调用边界分类。渠道的 429 和站点网关的 429 由各自的请求层处理。
export function databaseFailure(error, fallback) {
    const message = [error?.message, error?.cause?.message].join(' ');
    if (/\bD1(?:_ERROR)?\b/i.test(message) && /exceeded|reached|exhausted/i.test(message)
        && /daily|today|per day/i.test(message)) {
        if (/rows? written|write limit/i.test(message)) return 'D1_WRITE_LIMIT';
        if (/rows? read|read limit/i.test(message)) return 'D1_READ_LIMIT';
        return 'D1_DAILY_LIMIT';
    }
    if (error?.status === 429 || /(?:HTTP|status|failed:)\s*429\b|rate limit|too many requests/i.test(message)) {
        return 'DATABASE_RATE_LIMIT';
    }
    return fallback;
}

export class FileDatabaseError extends Error {
    constructor(cause, operation) {
        super('File database operation failed', { cause });
        this.code = databaseFailure(cause, operation);
        this.operation = operation;
    }
}

export async function fileDatabaseOperation(operation, action) {
    try {
        return await action();
    } catch (cause) {
        throw new FileDatabaseError(cause, operation);
    }
}
