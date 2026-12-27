import assert from 'node:assert/strict';
import { createContext } from './helpers/context.js';
import { sqliteDatabase } from './helpers/database.js';
import * as scan from '../functions/api/manage/dedup/scan.js';

describe('duplicate scan (read-only, Node-only)', () => {
    let fixture;

    beforeEach(async () => {
        const { db, sqlite } = await sqliteDatabase();
        const objects = new Map();
        const env = {
            img_d1: sqlite,
            img_r2: {
                async get(id) {
                    return objects.has(id) ? { body: new Response(objects.get(id)).body } : null;
                },
            },
        };
        fixture = { db, sqlite, objects, env };
    });
    afterEach(() => fixture.sqlite.db.close());

    function ctx(extra = {}) {
        return createContext('https://test/api/manage/dedup/scan', {
            method: 'POST',
            env: { ...fixture.env, SERVER_RUNTIME: 'node' },
            ...extra,
        });
    }

    async function seed(files) {
        for (const file of files) {
            const meta = { ...file.metadata };
            const content = file.content ?? 'file-content';
            if (meta.FileSizeBytes === undefined && !file.noSize) meta.FileSizeBytes = content.length;
            await fixture.db.put(file.id, '', { metadata: meta });
            fixture.objects.set(file.id, content);
        }
    }

    it('returns 501 when SERVER_RUNTIME is absent (Workers/Pages even with D1 bound)', async () => {
        const env = { ...fixture.env, SERVER_RUNTIME: undefined, img_d1: { prepare: () => {} } };
        const c = createContext('https://test/api/manage/dedup/scan', { method: 'POST', env });
        const response = await scan.onRequest(c);
        assert.equal(response.status, 501);
        assert.equal((await response.json()).supported, false);
    });

    it('groups identical content and keeps the earliest record regardless of file order', async () => {
        await seed([
            { id: 'new.png', metadata: { FileName: 'new.png', Channel: 'CloudflareR2', TimeStamp: 300 }, content: 'same' },
            { id: 'old.png', metadata: { FileName: 'old.png', Channel: 'CloudflareR2', TimeStamp: 100 }, content: 'same' },
            { id: 'mid.png', metadata: { FileName: 'mid.png', Channel: 'CloudflareR2', TimeStamp: 200 }, content: 'same' },
            { id: 'unique.png', metadata: { FileName: 'unique.png', Channel: 'CloudflareR2', TimeStamp: 50 }, content: 'other' },
        ]);
        const body = await (await scan.onRequest(ctx())).json();
        assert.equal(body.complete, true);
        assert.equal(body.scanned, 4);
        assert.equal(body.duplicateGroups.length, 1);
        const group = body.duplicateGroups[0];
        assert.equal(group.keep.id, 'old.png');
        assert.deepEqual(group.duplicates.map(d => d.id), ['mid.png', 'new.png']);
        assert.equal(body.redundantCopies, 2);
    });

    it('reports a failed page as an incomplete scan', async () => {
        const prepare = fixture.sqlite.prepare.bind(fixture.sqlite);
        fixture.sqlite.prepare = sql => {
            if (sql.includes('FROM files')) throw new Error('page read failed');
            return prepare(sql);
        };
        const body = await (await scan.onRequest(ctx())).json();
        assert.equal(body.complete, false);
        assert.equal(body.chunkErrors.length, 1);
        assert.equal(body.chunkErrors[0].chunk, 0);
    });

    it('counts unreadable channels as readErrors instead of hashing fallbacks', async () => {
        // 非 R2 渠道无本地绑定 → readErrors,不产生假分组
        await seed([
            { id: 'tg1.png', metadata: { FileName: 'tg1.png', Channel: 'TelegramNew', TimeStamp: 1 }, content: 'same' },
            { id: 'tg2.png', metadata: { FileName: 'tg2.png', Channel: 'TelegramNew', TimeStamp: 2 }, content: 'same' },
        ]);
        const body = await (await scan.onRequest(ctx())).json();
        assert.equal(body.readErrors.length, 2);
        assert.equal(body.duplicateGroups.length, 0);
        // 有内容读取失败就不算「完整扫描」
        assert.equal(body.complete, false);
    });

    it('skips oversized files and reports them separately', async () => {
        await seed([
            { id: 'big.png', metadata: { FileName: 'big.png', Channel: 'CloudflareR2', TimeStamp: 1, FileSizeBytes: 500 * 1024 * 1024 }, content: 'big' },
        ]);
        const c = createContext('https://test/api/manage/dedup/scan?maxFileMB=100', { method: 'POST', env: { ...fixture.env, SERVER_RUNTIME: 'node' } });
        const body = await (await scan.onRequest(c)).json();
        assert.deepEqual(body.skippedOversized, ['big.png']);
        assert.equal(body.duplicateGroups.length, 0);
        // 超限跳过也是「部分扫描」:不算完整成功
        assert.equal(body.complete, false);
    });

    it('GET probes deployment capability without scanning', async () => {
        await seed([
            { id: 'a.png', metadata: { FileName: 'a.png', Channel: 'CloudflareR2', TimeStamp: 1 }, content: 'x' },
        ]);
        const c = createContext('https://test/api/manage/dedup/scan', { method: 'GET', env: { ...fixture.env, SERVER_RUNTIME: 'node' } });
        const res = await scan.onRequest(c);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { supported: true });

        const pages = createContext('https://test/api/manage/dedup/scan', { env: { SERVER_RUNTIME: 'pages', img_url: { get() {} } } });
        const unsupported = await scan.onRequest(pages);
        assert.equal(unsupported.status, 200);
        assert.deepEqual(await unsupported.json(), { supported: false });
    });

    it('stops within the time budget and marks the report timedOut and incomplete', async () => {
        await seed([
            { id: 'a.png', metadata: { FileName: 'a.png', Channel: 'CloudflareR2', TimeStamp: 1 }, content: 'x' },
            { id: 'b.png', metadata: { FileName: 'b.png', Channel: 'CloudflareR2', TimeStamp: 2 }, content: 'y' },
        ]);
        const c = createContext('https://test/api/manage/dedup/scan?timeoutMs=0', { method: 'POST', env: { ...fixture.env, SERVER_RUNTIME: 'node' } });
        const body = await (await scan.onRequest(c)).json();
        assert.equal(body.complete, false);
        assert.equal(body.timedOut, true);
    });

    it('fail-closed: records without a trustworthy FileSizeBytes are skipped, not read unbounded', async () => {
        await seed([
            { id: 'unknown.png', metadata: { FileName: 'unknown.png', Channel: 'CloudflareR2', TimeStamp: 1 }, content: 'same-bytes', noSize: true },
            { id: 'known.png', metadata: { FileName: 'known.png', Channel: 'CloudflareR2', TimeStamp: 2 }, content: 'same-bytes' },
        ]);
        const body = await (await scan.onRequest(ctx())).json();
        assert.deepEqual(body.skippedOversized, ['unknown.png']);
        // 判别性:两条内容相同,若 fail-closed 失效而读入 unknown.png,会形成重复组
        assert.equal(body.duplicateGroups.length, 0);
        assert.equal(body.scanned, 2);
    });

    it('paginates files, excluding expired files and temporary uploads', async () => {
        await seed([
            ...Array.from({ length: 260 }, (_, i) => ({
                id: 'f' + i, metadata: { Channel: 'CloudflareR2', TimeStamp: i + 1 },
            })),
            { id: 'expired', metadata: { Channel: 'CloudflareR2', TimeStamp: 1, ExpiresAt: 10 } },
            { id: 'chunk_pending', metadata: { uploadId: 'upload', chunkIndex: 0 } },
        ]);
        const report = await (await scan.onRequest(ctx())).json();
        assert.equal(report.complete, true);
        assert.equal(report.scanned, 260);
        assert.equal(report.duplicateGroups[0].count, 260);
    });

    it('does not hash a truncated stream as a complete file', async () => {
        await seed([{ id: 'a.png', metadata: { Channel: 'CloudflareR2' } }]);
        fixture.env.img_r2.get = async () => ({ body: new Response('x').body, size: 10 });
        const report = await (await scan.onRequest(ctx())).json();
        assert.equal(report.readErrors.length, 1);
        assert.equal(report.totalGroups, 0);
        assert.equal(report.complete, false);
    });

    it('detects concurrent file edits but ignores changes to settings', async () => {
        await seed([{ id: 'a.png', metadata: { Channel: 'CloudflareR2' } }]);
        const originalGet = fixture.env.img_r2.get;
        fixture.env.img_r2.get = async id => {
            await fixture.db.put('manage@sysConfig@upload', '{}');
            return originalGet(id);
        };
        const unchanged = await (await scan.onRequest(ctx())).json();
        assert.equal(unchanged.complete, true);
        assert.equal(unchanged.indexChanged, false);

        fixture.env.img_r2.get = async id => {
            await fixture.db.put(id, '', { metadata: { Channel: 'CloudflareR2', TimeStamp: 2 } });
            return originalGet(id);
        };
        const report = await (await scan.onRequest(ctx())).json();
        assert.equal(report.complete, false);
        assert.equal(report.indexChanged, true);
    });

    it('cancels an object that arrives after the scan timed out', async () => {
        await seed([{ id: 'late.png', metadata: { Channel: 'CloudflareR2' } }]);
        let release;
        let cancelled = false;
        fixture.env.img_r2.get = () => new Promise(resolve => { release = resolve; });
        const c = ctx();
        c.request = new Request('https://test/api/manage/dedup/scan?timeoutMs=20', { method: 'POST' });
        const report = await (await scan.onRequest(c)).json();
        assert.equal(report.timedOut, true);
        release({ body: new ReadableStream({ cancel() { cancelled = true; } }) });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(cancelled, true);
    });

    it('bounds reads by the actual stored object size even when metadata lies smaller', async () => {
        // 作者复现:元数据 FileSizeBytes=1,存储对象实际 1.5MB > maxFileMB=1
        // → 不得整读,以存储返回的 obj.size 为准计入 skippedOversized
        const big = 'x'.repeat(1500 * 1024);
        await seed([
            { id: 'liar.png', metadata: { FileName: 'liar.png', Channel: 'CloudflareR2', TimeStamp: 1, FileSizeBytes: 1 }, content: big },
        ]);
        const origGet = fixture.env.img_r2.get;
        fixture.env.img_r2.get = async (id) => {
            const obj = await origGet(id);
            if (!obj) return null;
            return { body: obj.body, size: fixture.objects.get(id)?.length ?? 0 };
        };
        const c = createContext('https://test/api/manage/dedup/scan?maxFileMB=1', { method: 'POST', env: { ...fixture.env, SERVER_RUNTIME: 'node' } });
        const body = await (await scan.onRequest(c)).json();
        assert.deepEqual(body.skippedOversized, ['liar.png']);
        assert.equal(body.duplicateGroups.length, 0);
        assert.equal(body.complete, false);
    });

    it('aborts stream reads past the cap even when the adapter reports no object size', async () => {
        // obj.size 缺失的适配层:靠有界读取兜底,实际消费字节数不得超过 cap 越过一个 chunk
        const chunkSize = 64 * 1024;
        const totalBytes = 24 * chunkSize; // 1.5MB,24 个 64KB chunk
        let pulled = 0;
        const payload = new TextEncoder().encode('y'.repeat(chunkSize));
        const stream = new ReadableStream({
            pull(controller) {
                if (pulled >= totalBytes) { controller.close(); return; }
                pulled += payload.length;
                controller.enqueue(payload.slice());
            },
        });
        await seed([
            { id: 'nostreamsize.png', metadata: { FileName: 'nostreamsize.png', Channel: 'CloudflareR2', TimeStamp: 1, FileSizeBytes: 1 }, content: '' },
        ]);
        const origGet = fixture.env.img_r2.get;
        fixture.env.img_r2.get = async (id) => id === 'nostreamsize.png'
            ? { body: stream }
            : await origGet(id);
        const c = createContext('https://test/api/manage/dedup/scan?maxFileMB=1', { method: 'POST', env: { ...fixture.env, SERVER_RUNTIME: 'node' } });
        const body = await (await scan.onRequest(c)).json();
        assert.deepEqual(body.skippedOversized, ['nostreamsize.png']);
        // 有界:cap 1MiB,越过即止;吞完 1.5MB 会突破此断言
        assert.ok(pulled <= 1024 * 1024 + 2 * chunkSize, `read too much: ${pulled} bytes`);
        assert.equal(body.complete, false);
    });

    it('keeps the earliest valid timestamp and never treats unknown time as earliest', async () => {
        await seed([
            { id: 'unknown.png', metadata: { FileName: 'unknown.png', Channel: 'CloudflareR2' }, content: 'same' },
            { id: 'later.png', metadata: { FileName: 'later.png', Channel: 'CloudflareR2', TimeStamp: 300 }, content: 'same' },
            { id: 'earliest.png', metadata: { FileName: 'earliest.png', Channel: 'CloudflareR2', TimeStamp: 100 }, content: 'same' },
            { id: 'negative.png', metadata: { FileName: 'negative.png', Channel: 'CloudflareR2', TimeStamp: -5 }, content: 'same' },
        ]);
        const body = await (await scan.onRequest(ctx())).json();
        assert.equal(body.duplicateGroups.length, 1);
        const group = body.duplicateGroups[0];
        assert.equal(group.count, 4);
        // 缺失/非法(负数)时间戳不参与「最早」:有效时间戳里最小的才可保留
        assert.equal(group.keep.id, 'earliest.png');
        assert.equal(group.keepTimestampUnknown, undefined);
    });

    it('flags the group when no member has a usable timestamp', async () => {
        await seed([
            { id: 'a.png', metadata: { FileName: 'a.png', Channel: 'CloudflareR2' }, content: 'same' },
            { id: 'b.png', metadata: { FileName: 'b.png', Channel: 'CloudflareR2', TimeStamp: 0 }, content: 'same' },
        ]);
        const body = await (await scan.onRequest(ctx())).json();
        const group = body.duplicateGroups[0];
        assert.equal(group.keepTimestampUnknown, true);
        assert.ok(['a.png', 'b.png'].includes(group.keep.id));
    });
});
