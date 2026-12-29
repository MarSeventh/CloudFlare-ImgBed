// 同时配置两种绑定时，读写、迁移和状态检查必须始终使用同一个数据源。
export function resolveDatabaseBinding(env) {
    if (typeof env.img_url?.get === 'function') {
        return { binding: env.img_url, usingKV: true, type: 'KV' };
    }
    const binding = env.img_d1;
    if (typeof binding?.prepare !== 'function') return null;

    let type = 'D1';
    if (binding.provider === 'sqlite') type = 'SQLite';
    if (binding.provider === 'turso') type = 'Turso';
    return { binding, usingKV: false, type };
}
