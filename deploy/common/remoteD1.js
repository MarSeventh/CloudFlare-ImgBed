import { createClient } from '@libsql/client/http';

// 只暴露项目实际使用的 D1 语句接口。每次 bind 创建独立语句，避免并发查询串参。
class RemoteStatement {
    constructor(execute, sql, params = []) {
        this.execute = execute;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        const values = params.map(value => {
            if (value === undefined) return null;
            return typeof value === 'boolean' ? Number(value) : value;
        });
        return new RemoteStatement(this.execute, this.sql, values);
    }

    async first(column) {
        const { results } = await this.all();
        const row = results[0];
        if (!row) return null;
        return column === undefined ? row : row[column];
    }

    all() {
        return this.execute(this.sql, this.params);
    }

    run() {
        return this.execute(this.sql, this.params);
    }
}

function libsqlExecutor(env, request) {
    const url = env.TURSO_DATABASE_URL?.replace(/^libsql:\/\//i, 'https://');
    if (!url?.startsWith('https://') || !env.TURSO_AUTH_TOKEN) {
        throw new Error('Configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN');
    }
    const client = createClient({ url, authToken: env.TURSO_AUTH_TOKEN, fetch: request });
    async function execute(sql, args) {
        const result = await client.execute({ sql, args });
        // libSQL 行也包含按位置访问的字段，D1 只返回列名。
        const results = result.rows.map(row => Object.fromEntries(
            result.columns.map((column, i) => [column, row[i]])
        ));
        return {
            success: true,
            results,
            meta: { changes: result.rowsAffected, last_row_id: Number(result.lastInsertRowid ?? 0) },
        };
    }
    return { execute, applySchemaBatch: statements => client.batch(statements, 'write') };
}

function d1Executor(env, request) {
    const { CF_ACCOUNT_ID, CF_D1_DATABASE_ID, CF_API_TOKEN } = env;
    if (!CF_ACCOUNT_ID || !CF_D1_DATABASE_ID || !CF_API_TOKEN) {
        throw new Error('Configure CF_ACCOUNT_ID, CF_D1_DATABASE_ID and CF_API_TOKEN');
    }
    const url = 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(CF_ACCOUNT_ID)
        + '/d1/database/' + encodeURIComponent(CF_D1_DATABASE_ID) + '/query';
    async function post(payload) {
        const response = await request(url, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + CF_API_TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            redirect: 'error',
        });
        if (!response.ok) throw new Error('D1 HTTP ' + response.status);
        const body = await response.json();
        const results = body.result;
        if (!body.success || !Array.isArray(results) || results.length !== (payload.batch?.length ?? 1) ||
            results.some(row => !row.success || !Array.isArray(row.results) || !row.meta)) {
            throw new Error('D1 query failed');
        }
        return results;
    }
    return {
        execute: async (sql, params) => (await post({ sql, params }))[0],
        applySchemaBatch: statements => post({ batch: statements.map(sql => ({ sql })) }),
    };
}

export function createRemoteD1(env, request = fetch) {
    let provider = env.DB_PROVIDER;
    if (!provider) {
        if (env.TURSO_DATABASE_URL && env.CF_D1_DATABASE_ID) {
            throw new Error('Set DB_PROVIDER when both databases are configured');
        }
        provider = env.CF_D1_DATABASE_ID ? 'd1' : 'turso';
    }
    if (provider !== 'turso' && provider !== 'd1') throw new Error('DB_PROVIDER must be turso or d1');
    const executor = provider === 'd1' ? d1Executor(env, request) : libsqlExecutor(env, request);
    async function run(operation, ...args) {
        try {
            return await operation(...args);
        } catch (error) {
            // 业务接口有时会返回 error.message。不要返回远程响应、SQL 或连接信息。
            const code = error.code ?? error.message;
            console.error('Remote database request failed', provider,
                /^(D1 HTTP \d{3}|[A-Z0-9_]+)$/.test(code) ? code : 'QUERY_ERROR');
            const failure = new Error('Database unavailable');
            if (code === 'D1 HTTP 429') failure.status = 429;
            throw failure;
        }
    }
    const query = (sql, params) => run(executor.execute, sql, params);
    return {
        provider,
        applySchemaBatch(statements) {
            return run(executor.applySchemaBatch, statements);
        },
        prepare(sql) {
            return new RemoteStatement(query, sql);
        },
    };
}
