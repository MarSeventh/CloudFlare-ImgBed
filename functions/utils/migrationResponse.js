// 只有已鉴权的管理接口可以返回进度。公开请求仅告知何时重试。
export function migrationUnavailable(progress, includeDetails = false) {
    const delay = progress.retryAt ? Math.ceil((progress.retryAt - Date.now()) / 1000) : 5;
    const body = { success: false, error: 'DATABASE_UPGRADING' };
    if (includeDetails) body.database = progress;
    return Response.json(body, {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': String(Math.max(1, delay)) },
    });
}
