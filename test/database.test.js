import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { D1Database } from '../functions/utils/d1Database.js';
import { sqliteDatabase } from './helpers/database.js';

describe('D1 database adapter', () => {
    it('pages through settings with a cursor instead of stopping at the limit', async () => {
        const { db } = await sqliteDatabase();
        // Session keys sort before sysConfig keys, so a single capped page would miss them.
        for (let i = 0; i < 5; i++) {
            await db.put(`manage@session@${i}`, '{}');
        }
        await db.put('manage@sysConfig@upload', '{"ok":true}');

        const names = [];
        let cursor = null;
        let pages = 0;
        do {
            const result = await db.list({ prefix: 'manage@', limit: 2, cursor });
            names.push(...result.keys.map(key => key.name));
            assert.equal(result.list_complete, !result.cursor);
            cursor = result.cursor;
            pages++;
        } while (cursor);

        assert.equal(pages, 3);
        assert.deepEqual(names.slice(-1), ['manage@sysConfig@upload']);
        assert.equal(new Set(names).size, 6);
    });

    it('keeps a single page complete when the settings fit within the limit', async () => {
        const { db } = await sqliteDatabase();
        await db.put('manage@sysConfig@upload', '{}');
        const result = await db.list({ prefix: 'manage@', limit: 1000 });
        assert.deepEqual(result.keys.map(key => key.name), ['manage@sysConfig@upload']);
        assert.equal(result.cursor, null);
        assert.equal(result.list_complete, true);
    });
});

describe('D1 literal prefix listing', () => {
    for (const kind of ['files', 'settings']) {
        for (const suffix of ['a'.repeat(80), '图片'.repeat(20), 'Case_%', 'emoji😀', '\ud7ff', '\uffff', '\u{10ffff}', `tail${'\u{10ffff}'.repeat(2)}`]) {
            it(`paginates ${kind} with literal prefix ${JSON.stringify(suffix)}`, async () => {
                const { sqlite, db } = await sqliteDatabase();
                try {
                    const prefix = (kind === 'settings' ? 'manage@session@' : 'blobs/') + suffix;
                    const expected = [prefix, `${prefix}/0`, `${prefix}/1`];
                    for (const key of [...expected, `${prefix.slice(0, -1)}!unrelated`, prefix.includes('Case_%') ? prefix.toLowerCase().replace('%', 'wildcard') : `unrelated/${suffix}`]) {
                        await db.put(key, 'value');
                    }
                    const names = [];
                    let cursor = null;
                    do {
                        const result = await db.list({ prefix, limit: 2, cursor });
                        names.push(...result.keys.map(key => key.name));
                        assert.equal(result.list_complete, !result.cursor);
                        cursor = result.cursor;
                    } while (cursor);
                    assert.deepEqual(names, expected);
                    assert.deepEqual((await db.list({ prefix: `${prefix}/missing` })).keys, []);
                } finally {
                    sqlite.db.close();
                }
            });
        }
    }

    it('handles a prefix made entirely of the highest Unicode code point', async () => {
        const { sqlite, db } = await sqliteDatabase();
        try {
            const prefix = '\u{10ffff}';
            await db.put('other', 'unrelated');
            await db.put(prefix, 'one');
            await db.put(`${prefix}/image`, 'two');
            assert.deepEqual((await db.list({ prefix })).keys.map(key => key.name), [prefix, `${prefix}/image`]);
            assert.deepEqual((await db.list()).keys.map(key => key.name), ['other', prefix, `${prefix}/image`]);
        } finally {
            sqlite.db.close();
        }
    });

    it('lists long file and settings prefixes on the local Cloudflare D1 runtime', async function() {
        this.timeout(30000);
        const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', d1Databases: ['DB'] });
        try {
            const binding = await mf.getD1Database('DB');
            const schema = (await readFile('database/init.sql', 'utf8')).replace(/--[^\n]*/g, '');
            for (const statement of schema.split(/(?=CREATE (?:TABLE|INDEX|TRIGGER))/).filter(sql => sql.trim())) {
                await binding.prepare(statement).run();
            }
            const db = new D1Database(binding);
            for (const prefix of [`blobs/ab/${'a'.repeat(64)}.tmp-`, `manage@session@${'会话'.repeat(20)}`]) {
                await db.put(`${prefix}0`, 'zero');
                await db.put(`${prefix}1`, 'one');
                const first = await db.list({ prefix, limit: 1 });
                assert.deepEqual(first.keys.map(key => key.name), [`${prefix}0`]);
                const next = await db.list({ prefix, limit: 1, cursor: first.cursor });
                assert.deepEqual(next.keys.map(key => key.name), [`${prefix}1`]);
                assert.equal(next.list_complete, true);
            }
        } finally {
            await mf.dispose();
        }
    });
});
