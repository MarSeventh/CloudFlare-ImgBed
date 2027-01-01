import { hashPassword } from './passwordHash.js';

const USERNAME = /^[A-Za-z0-9_\u4e00-\u9fff-]{2,32}$/;
const MAX_ACCOUNTS = 20;

function accountName(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    return USERNAME.test(name) ? name : '';
}

export function findUploadAccount(user, username) {
    const key = accountName(username).toLowerCase();
    if (!key || !Array.isArray(user?.accounts)) return;
    return user.accounts.find(account => accountName(account?.username).toLowerCase() === key);
}

// 旧客户端不提交账号字段时保留原配置。只有显式提交的列表才会替换原列表。
export async function prepareUploadAccounts(current, submitted, adminPassword) {
    const { accountsEnabled = current.accountsEnabled, accounts = current.accounts } = submitted;
    if (typeof accountsEnabled !== 'boolean' || !Array.isArray(accounts) || accounts.length > MAX_ACCOUNTS) {
        return { error: 'Invalid upload account settings' };
    }
    if ((accountsEnabled || accounts.length) && !(typeof adminPassword === 'string' && adminPassword.trim())) {
        return { error: 'Upload accounts require an administrator password' };
    }

    // 先校验整组输入，再对新增或重设的密码进行哈希。
    const names = new Set();
    const rows = [];
    for (const row of accounts) {
        const username = accountName(row?.username);
        const key = username.toLowerCase();
        if (!username || names.has(key)) {
            return { error: 'Invalid or duplicate upload account name' };
        }
        names.add(key);

        const previous = findUploadAccount(current, username);
        const { enabled = previous?.enabled ?? true, password = '' } = row;
        if (typeof enabled !== 'boolean' || typeof password !== 'string' ||
            ((!previous || password) && (password.length < 8 || password.length > 128))) {
            return { error: 'Invalid upload account status or password' };
        }
        rows.push({ username, enabled, password, previous });
    }

    const saved = [];
    for (const { username, enabled, password, previous } of rows) {
        // 账号 ID 跟踪同一用户，版本号保证停用再启用后旧会话仍然失效。
        const changed = !previous || password || enabled !== previous.enabled || accountsEnabled !== current.accountsEnabled;
        saved.push({
            username,
            enabled,
            id: previous?.id ?? crypto.randomUUID(),
            revision: changed ? crypto.randomUUID() : previous.revision,
            passwordHash: password ? await hashPassword(password) : previous.passwordHash,
        });
    }
    return { accountsEnabled, accounts: saved };
}
