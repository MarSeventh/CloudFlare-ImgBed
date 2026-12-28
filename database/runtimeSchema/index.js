import init from '../init.sql';
import { ensureRuntimeSchema } from '../structure.js';

export async function prepareRuntimeSchema(db) {
    await ensureRuntimeSchema(db, init);
}
