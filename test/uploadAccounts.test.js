import assert from 'node:assert/strict';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import * as passwords from '../functions/utils/auth/passwordHash.js';
import * as accounts from '../functions/utils/auth/uploadAccounts.js';
import * as sessionConfig from '../functions/utils/auth/sessionConfig.js';

// Load the existing handlers together. Only storage and API-token lookup are external.
describe('named upload accounts', () => {
    const first = { username: 'Editor', password: 'first-password', enabled: true };
    const second = { username: '小林', password: 'second-password', enabled: true };
    const env = { BASIC_USER: 'owner', BASIC_PASS: 'owner-password' };
    let db, security, login, check, core, sessions;

    beforeEach(async () => {
        db = memoryDatabase();
        const shared = {
            ...passwords, ...accounts, ...sessionConfig,
            getDatabase: () => db,
            fetchSecurityConfig: () => security.getSecurityConfig(db, env),
            validateApiToken: async () => ({ valid: false }),
        };
        sessions = await loadFunction('functions/utils/auth/sessionManager.js', shared);
        const handlers = { ...shared, ...sessions };
        security = await loadFunction('functions/api/manage/sysConfig/security.js', handlers);
        login = await loadFunction('functions/api/auth/login.js', handlers);
        check = await loadFunction('functions/api/auth/sessionCheck.js', handlers);
        core = await loadFunction('functions/utils/auth/authCore.js', handlers);
    });

    function post(path, payload) {
        return createContext('https://test/api/' + path, {
            env, method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' },
        });
    }

    async function save(user, expected = 200, admin) {
        const result = await security.onRequest(post('manage/sysConfig/security', { auth: { user, admin } }));
        assert.equal(result.status, expected, await result.text());
    }

    async function signIn(payload, expected = 200) {
        const response = await login.onRequestPost(post('auth/login', payload));
        assert.equal(response.status, expected);
        if (expected !== 200) return assert.equal(response.headers.get('Set-Cookie'), null);
        assert.equal(await response.text(), 'Login success');
        const cookie = response.headers.get('Set-Cookie');
        assert.match(cookie, /^user_session=.+HttpOnly/);
        return cookie.split(';')[0];
    }

    async function status(cookie = '') {
        const context = createContext('https://test/api/auth/sessionCheck', { env, headers: { Cookie: cookie } });
        return (await check.onRequestGet(context)).json();
    }

    async function allowed(cookie, scope = 'user') {
        const { request } = createContext('https://test/upload', { headers: { Cookie: cookie } });
        return (await core.authenticate({ env, request, url: new URL(request.url), authScope: scope })).authorized;
    }

    it('keeps shared-code and anonymous sites compatible and closes access with zero active accounts', async () => {
        const anonymous = await signIn({});
        assert.deepEqual(await status(), { valid: false, userRequired: false, adminRequired: true });
        assert.equal(await allowed(''), true);
        await save({ accountsEnabled: true, accounts: [] });
        assert.deepEqual(await status(anonymous), {
            valid: false, userRequired: true, adminRequired: true, accountLoginEnabled: true, authCodeEnabled: false,
        });
        assert.equal(await allowed(anonymous), false);
        assert.equal(await allowed(''), false);
        await signIn({}, 401);
        await signIn({ authCode: '' }, 401);
        await save({ authCode: 'shared-code', accounts: [first] });
        const shared = await signIn({ authCode: 'shared-code' });
        assert.equal((await status(shared)).authCodeEnabled, true);
        assert.equal(await allowed(shared), true);
        assert.equal(await allowed('authCode=shared-code'), true);
        await signIn({ authCode: 'shared-code', username: first.username }, 401);
        const named = await signIn(first);
        await save({ _clear: true });
        assert.equal(await allowed(named), true);
        assert.equal(await allowed(shared), false);
        assert.equal(await allowed('authCode=shared-code'), false);
        await signIn({ authCode: 'shared-code' }, 401);
        assert.equal(await allowed(await signIn(first)), true);
    });

    it('uses the existing user scope, never elevates it and revokes only the changed account', async () => {
        await save({ accountsEnabled: true, accounts: [first, second] });
        const a = await signIn({ username: ' editor ', password: first.password });
        const b = await signIn(second);
        assert.equal((await status(a)).authType, 'user');
        assert.equal(await allowed(a), true);
        assert.equal(await allowed(a, 'admin'), false);
        const admin = await sessions.createSession(env, 'admin', env.BASIC_USER);
        assert.equal((await status(admin.cookie.split(';')[0] + '; ' + a)).authType, 'admin');
        for (const credentials of [
            { username: 'missing', password: first.password }, { username: second.username, password: first.password },
            { password: first.password }, { username: first.username, password: [] },
        ]) await signIn(credentials, 401);

        const unchanged = { username: second.username };
        const disabled = { username: first.username, enabled: false };
        await save({ accounts: [disabled, unchanged] });
        assert.equal(await allowed(a), false);
        assert.equal((await status(a)).valid, false);
        await signIn(first, 401);
        await save({ accounts: [{ ...disabled, enabled: true }, unchanged] });
        assert.equal(await allowed(a), false);
        const renewed = await signIn(first);
        await save({ accounts: [{ ...first, password: 'replacement' }, unchanged] });
        assert.equal(await allowed(renewed), false);
        await signIn(first, 401);
        const replacement = await signIn({ username: first.username, password: 'replacement' });
        await save({ accounts: [unchanged] });
        await save({ accounts: [first, unchanged] });
        assert.equal(await allowed(replacement), false);
        assert.equal(await allowed(b), true);
        await save({ accountsEnabled: false });
        await signIn(second, 401);
        await save({ accountsEnabled: true });
        assert.equal(await allowed(b), false);
    });

    it('masks secrets, accepts legacy saves, validates the full list and rejects unprotected administration', async () => {
        const submitted = { ...first, passwordHash: 'untrusted', id: 'untrusted', revision: 'untrusted' };
        await save({ accountsEnabled: true, accounts: [submitted] });
        const getUser = async () => (await security.getSecurityConfig(db, env)).auth.user;
        const original = await getUser();
        const [stored] = original.accounts;
        assert.match(stored.passwordHash, /^\$pbkdf2\$/);
        assert.notEqual(stored.id, 'untrusted');
        assert.notEqual(stored.revision, 'untrusted');
        assert.ok(!JSON.stringify(original).includes(first.password));
        const view = await security.onRequest(createContext('https://test/api/manage/sysConfig/security', { env }));
        assert.deepEqual((await view.json()).auth.user.accounts, [{ username: first.username, enabled: true }]);
        await save({ authCode: '' });
        await save({ authCode: '   ' }, 400);
        for (const rows of [
            [first, { ...first, username: 'editor' }], [second, { username: 'invalid user' }],
            [{ username: 'new' }], [{ ...first, password: 'short' }], [{ ...first, enabled: 'yes' }],
            Array.from({ length: 21 }, (_, i) => ({ ...first, username: 'user' + i })),
        ]) await save({ accounts: rows }, 400);
        await save({}, 400, { _clear: true });
        assert.deepEqual(await getUser(), original);
    });
});
