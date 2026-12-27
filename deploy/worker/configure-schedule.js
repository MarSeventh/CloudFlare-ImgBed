// 只更新当前 Worker 的 Cron Triggers，不重新部署代码或路由。
export async function configureSchedule(env, request = fetch) {
    const cron = env.MAINTENANCE_CRON?.trim() || env.EXPIRY_CLEANUP_CRON?.trim() || '*/30 * * * *';
    const disabled = cron.toLowerCase() === 'off';
    const fields = cron.split(/\s+/);
    if (!disabled && fields.length !== 5) {
        throw new Error('Expected a five-field Cron expression.');
    }

    const account = encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID);
    const worker = encodeURIComponent(env.WORKER_NAME);
    // Cloudflare 用一次 PUT 替换计划。只有显式关闭时才清空，失败时不做删除或回退。
    const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/schedules`;
    const response = await request(url, {
        method: 'PUT',
        headers: {
            Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(disabled ? [] : [{ cron: fields.join(' ') }]),
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
        throw new Error(`Cloudflare rejected the schedule update (HTTP ${response.status}).`);
    }
    const result = await response.json();
    if (!result.success) throw new Error('Cloudflare did not confirm the schedule update.');
}

async function main() {
    try {
        await configureSchedule(process.env);
        console.log('Worker maintenance schedule updated.');
    } catch (error) {
        // 非 JSON 响应的解析错误可能带有响应原文，避免直接写进 Actions 日志。
        const reason = error instanceof SyntaxError ? 'Unexpected Cloudflare response.' : error.message;
        console.warn(`::warning title=Worker deployed, maintenance schedule not confirmed::${reason} Check the Cron expression, API token permissions and Cron Trigger quota.`);
    }
}

if (import.meta.filename === process.argv[1]) main();
