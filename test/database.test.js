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
});

describe('D1 literal prefix listing', () => {
    for (const kind of ['files', 'settings']) {
        it(`paginates ${kind} using a case-sensitive literal prefix`, async () => {
            const { sqlite, db } = await sqliteDatabase();
            try {
                const suffix = 'Case_%';
                const prefix = (kind === 'settings' ? 'manage@session@' : 'blobs/') + suffix;
                const expected = [prefix, `${prefix}/0`, `${prefix}/1`];
                for (const key of [...expected, `${prefix.slice(0, -1)}!unrelated`, prefix.toLowerCase().replace('%', 'wildcard')]) {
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
