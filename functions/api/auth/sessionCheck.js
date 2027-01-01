import { validateAnySession } from "../../utils/auth/sessionManager.js";
import { fetchSecurityConfig } from "../../utils/sysConfig.js";

/**
 * 会话检查接口
 * 用于前端路由守卫检查当前会话是否有效
 * 同时返回各端是否需要认证
 */
export async function onRequestGet(context) {
    const { request, env } = context;

    let securityConfig, sessionResult;
    try {
        securityConfig = await fetchSecurityConfig(env, { throwOnError: true });
        sessionResult = await validateAnySession(env, request, securityConfig.auth.user);
    } catch (error) {
        console.error('Session check unavailable:', error);
        return new Response(JSON.stringify({ error: 'Session check unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    const adminUsername = securityConfig.auth.admin.adminUsername;
    const adminPassword = securityConfig.auth.admin.adminPassword;
    const user = securityConfig.auth.user;

    const adminRequired = !!(adminUsername && adminUsername.trim()) || !!(adminPassword && adminPassword.trim());
    const authCodeEnabled = !!user.authCode?.trim();
    const accountLoginEnabled = user.accountsEnabled === true;

    return new Response(JSON.stringify({
        valid: sessionResult.valid,
        ...(sessionResult.valid && { authType: sessionResult.session.authType }),
        adminRequired,
        userRequired: authCodeEnabled || accountLoginEnabled,
        ...(accountLoginEnabled && { accountLoginEnabled, authCodeEnabled }),
    }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
    });
}
