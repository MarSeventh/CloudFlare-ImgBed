import { Cron } from 'croner';

// Cloudflare 按 UTC 调度，星期日到星期六对应 1 到 7。
function maintenanceSchedule(cronExpression, intervalMinutes) {
    const expression = cronExpression?.trim();
    if (expression?.toLowerCase() === 'off') return null;

    // 旧配置从服务启动时开始计时，90 分钟等间隔无法直接换成分钟字段。
    const legacyInterval = String(intervalMinutes ?? '').trim();
    if (!expression && legacyInterval) {
        const delay = Number(legacyInterval) * 60_000;
        return Number.isFinite(delay) && delay > 0 ? () => delay : null;
    }

    // Croner 还接受单个日期和 @hourly 等别名，Workers 只接受五段式计划。
    const fields = (expression || '*/30 * * * *').split(/\s+/);
    if (fields.length !== 5) throw new Error('Expected a five-field Cron expression');
    const cron = new Cron(fields.join(' '), {
        mode: '5-part',
        timezone: 'UTC',
        alternativeWeekdays: true,
        domAndDow: true,
    });
    return now => cron.msToNext(now);
}

export function startMaintenanceTimer({
    runMaintenanceJob, createEnv, cronExpression, intervalMinutes,
    schedule = setTimeout, now = () => new Date(),
}) {
    let nextDelay;
    try {
        nextDelay = maintenanceSchedule(cronExpression, intervalMinutes);
    } catch (error) {
        console.error(`Invalid MAINTENANCE_CRON: ${error.message}`);
        return null;
    }
    if (!nextDelay) return null;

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

    function scheduleNext(delay = nextDelay(now())) {
        if (delay === null) {
            console.error('MAINTENANCE_CRON has no future run');
            return null;
        }
        // Node 会把超过 32 位有符号整数的延时缩短到 1 毫秒。
        const maxDelay = 2_147_483_647;
        const timer = delay > maxDelay
            ? schedule(() => scheduleNext(delay - maxDelay), maxDelay)
            : schedule(() => {
                scheduleNext();
                return runOnce();
            }, delay);
        timer?.unref?.();
        return runOnce;
    }

    return scheduleNext();
}
