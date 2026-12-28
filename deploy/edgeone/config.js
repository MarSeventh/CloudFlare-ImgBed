export const databaseKeys = {
    turso: ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN'],
    d1: ['CF_ACCOUNT_ID', 'CF_D1_DATABASE_ID', 'CF_API_TOKEN'],
};

export const configKeys = [
    'DB_PROVIDER', ...Object.values(databaseKeys).flat(), 'EDGEONE_VARS', 'MAINTENANCE_CRON',
    'EDGEONE_API_TOKEN', 'EDGEONE_PROJECT_NAME', 'EDGEONE_AREA', 'IMGBED_CONFIG',
];

const reserved = new Set([
    ...configKeys, 'MAINTENANCE_TOKEN',
    'img_d1', 'img_url', 'img_r2', 'SERVER_RUNTIME', 'STRICT_SECURITY_CONFIG', 'DNS_LOOKUP',
    '__proto__', 'constructor', 'prototype',
]);

export function projectConfig(env, nameOverride) {
    const name = (nameOverride || env.EDGEONE_PROJECT_NAME || 'cloudflare-imgbed').trim();
    const area = (env.EDGEONE_AREA || 'global').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) {
        throw new Error('Invalid EDGEONE_PROJECT_NAME');
    }
    if (!['global', 'overseas', 'chinese-mainland'].includes(area)) {
        throw new Error('EDGEONE_AREA must be global, overseas or chinese-mainland');
    }
    return { name, area };
}

function siteVariables(json) {
    if (!json) return {};
    let vars;
    try {
        vars = JSON.parse(json);
    } catch {
        // JSON 解析错误可能包含密钥片段。
        throw new Error('EDGEONE_VARS must be a valid JSON object');
    }
    if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
        throw new Error('EDGEONE_VARS must be a JSON object');
    }
    const result = {};
    for (const [key, entry] of Object.entries(vars)) {
        if (key === 'MAINTENANCE_CRON') {
            throw new Error('Set MAINTENANCE_CRON separately from EDGEONE_VARS');
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || reserved.has(key)) {
            throw new Error('Invalid or reserved variable name in EDGEONE_VARS');
        }
        // 兼容 WORKER_VARS 的描述格式。Makers 不区分普通变量和只写密钥。
        let value = entry;
        if (entry && typeof entry === 'object') {
            if (!Object.hasOwn(entry, 'value') ||
                (Object.hasOwn(entry, 'type') && !['text', 'secret'].includes(entry.type))) {
                throw new Error('EDGEONE_VARS descriptors require value and an optional text/secret type');
            }
            value = entry.value;
        }
        if (!['string', 'boolean'].includes(typeof value) && !Number.isFinite(value)) {
            throw new Error('EDGEONE_VARS values must be strings, booleans or finite numbers');
        }
        result[key] = String(value);
    }
    return result;
}

// 仅同步选中的数据库凭据及站点变量，不复制整个进程环境。
export function deploymentConfig(env) {
    let provider = env.DB_PROVIDER;
    if (!provider) {
        const configured = Object.keys(databaseKeys).filter(name => databaseKeys[name].some(key => env[key]));
        if (!configured.length) throw new Error('Configure Turso or D1 database credentials');
        if (configured.length > 1) throw new Error('Set DB_PROVIDER when both databases are configured');
        provider = configured[0];
    }
    if (!Object.hasOwn(databaseKeys, provider)) throw new Error('DB_PROVIDER must be turso or d1');
    const config = { ...siteVariables(env.EDGEONE_VARS), DB_PROVIDER: provider };
    for (const key of databaseKeys[provider]) {
        if (!env[key]?.trim()) throw new Error(`Missing ${key}`);
        config[key] = env[key].trim();
    }
    return config;
}

// 一次替换整份站点配置，切换数据库或移除站点变量时不会混入旧值。
export function productionSettings(env) {
    const supplied = [...Object.values(databaseKeys).flat(), 'DB_PROVIDER', 'EDGEONE_VARS', 'MAINTENANCE_CRON']
        .some(key => env[key]);
    if (!supplied) return null;
    return JSON.stringify({
        ...deploymentConfig(env),
        MAINTENANCE_CRON: env.MAINTENANCE_CRON?.trim() || '',
    });
}

export function readProductionSettings(value) {
    if (!value) throw new Error('Missing IMGBED_CONFIG. Deploy once with the database credentials and EDGEONE_API_TOKEN.');
    try {
        const settings = JSON.parse(value);
        if (!Object.hasOwn(databaseKeys, settings.DB_PROVIDER)) throw new Error();
        return settings;
    } catch {
        throw new Error('Invalid IMGBED_CONFIG in the Makers production environment');
    }
}
