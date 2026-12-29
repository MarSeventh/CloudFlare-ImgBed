// KV 没有原子比较交换。租约只能减少并发执行，迁移任务必须能安全地重复处理同一批数据。
export function kvMigrationStore(kv) {
    const key = (id, part) => `manage@migration@${id}@${part}`;

    async function load(id) {
        // 独立记录完成状态，迟到的进度写入不能让已完成任务重新启动。
        const completed = await kv.get(key(id, 'ready'));
        if (completed !== null) return { state: JSON.parse(completed) };

        const [checkpoint, lease] = await Promise.all([
            kv.get(key(id, 'checkpoint')),
            kv.get(key(id, 'lease')),
        ]);
        const saved = JSON.parse(checkpoint);
        const active = JSON.parse(lease);
        // 租约只对领取时的进度有效。保存新进度后自动失效，无需立即删除刚写入的键。
        const revision = saved?.owner ?? null;
        const state = active?.base === revision ? active.state : saved?.state ?? null;
        return { state, revision };
    }

    return {
        // 领取和保存进度使用独立的键，连续批次仍需避开单键限频。
        minBatchInterval: 1100,
        maxBatches: 1,
        async read(id) {
            return (await load(id)).state;
        },
        async claim(id, previous, next) {
            const { state, revision } = await load(id);
            if (state?.status === 'ready' || JSON.stringify(state) !== JSON.stringify(previous)) return false;

            // 同一批次的领取和保存使用不同的键，避免触发单键每秒一次的写入限制。
            const lease = { base: revision, state: next };
            await kv.put(key(id, 'lease'), JSON.stringify(lease), { expirationTtl: 3600 });
            return (await load(id)).state?.owner === next.owner;
        },
        async save(id, owner, next) {
            const { state } = await load(id);
            if (state?.status !== 'running' || state.owner !== owner) return false;
            if (next.status === 'ready') {
                await kv.put(key(id, 'ready'), JSON.stringify(next));
            } else {
                await kv.put(key(id, 'checkpoint'), JSON.stringify({ owner, state: next }));
            }
            return true;
        },
    };
}
