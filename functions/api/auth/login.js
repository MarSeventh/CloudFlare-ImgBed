import { fetchSecurityConfig } from "../../utils/sysConfig.js";
import { verifyPassword, rehashIfNeeded, hashPassword } from "../../utils/auth/passwordHash.js";
import { findUploadAccount } from "../../utils/auth/uploadAccounts.js";
import { createSession } from "../../utils/auth/sessionManager.js";
import { getDatabase } from "../../utils/databaseAdapter.js";

export async function onRequestPost(context) {
    const { request, env } = context;
    const credentials = await request.json().catch(() => null);
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
        return new Response('Invalid credentials', { status: 400 });
    }

    // 读取安全设置
    let securityConfig;
    try {
        securityConfig = await fetchSecurityConfig(env, { throwOnError: true });
    } catch (error) {
        console.error('User login blocked because security config could not be loaded:', error);
        return new Response('Security config unavailable', { status: 503 });
    }

    const { username, password, authCode } = credentials;
    const user = securityConfig.auth.user;
    const deny = () => new Response('Unauthorized', { status: 401 });
    let account;
    if (username !== undefined || password !== undefined) {
        // 两种凭据不能混用。账号认证失败时不能回落到共享码或匿名登录。
        if (!user.accountsEnabled || authCode !== undefined || typeof password !== 'string' ||
            password.length < 8 || password.length > 128) return deny();

        account = findUploadAccount(user, username);
        if (!account?.enabled || !account.id || !account.revision || !account.passwordHash) {
            // 不存在和停用的账号也进行一次同等成本的密码运算。
            await hashPassword(password);
            return deny();
        }
        if (!await verifyPassword(password, account.passwordHash)) return deny();
    } else if (user.authCode?.trim()) {
        // 共享码继续兼容明文、SHA-256 和 PBKDF2 三种存储格式。
        if (typeof authCode !== 'string' || !await verifyPassword(authCode, user.authCode)) return deny();
        await rehashIfNeeded(getDatabase(env), authCode, user.authCode, 'auth.user.authCode');
    } else if (user.accountsEnabled) {
        return deny();
    }

    const { cookie } = await createSession(env, 'user', account?.username, account);
    return new Response('Login success', {
        status: 200,
        headers: {
            'Set-Cookie': cookie,
        },
    });
}
