// Docker 使用本地计时器，关闭或上次维护尚未结束时跳过本轮。
export function startMaintenanceTimer({ runMaintenanceJob, createEnv, intervalMinutes, schedule = setInterval }) {
    if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
        return null;
    }

    let running = false;
    async function runOnce() {
        if (running) return;
        running = true;
        try {
            const { expiry } = await runMaintenanceJob(createEnv(), 'node', { limit: 100 });
            if (expiry.deleted > 0 || expiry.failed > 0) {
                console.log(`Expired files cleanup: ${JSON.stringify(expiry)}`);
            }
        } catch (error) {
            console.error('Scheduled maintenance failed:', error);
        } finally {
            running = false;
        }
    }

    schedule(runOnce, intervalMinutes * 60 * 1000)?.unref?.();
    return runOnce;
}
