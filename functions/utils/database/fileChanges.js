// 文件记录逐条写入，只有成功的变更才参与同步。SQL 原生维护索引，
// KV 在同一批操作结束后追加一条日志，失败时调用方仍能区分已保存的文件。
export function fileSaves(db) {
    const files = db.index ? [] : null;
    return {
        async save(fileId, value, metadata) {
            await db.put(fileId, value, { metadata });
            files?.push({ fileId, metadata });
        },
        async update(fileId, record, metadata) {
            const saved = await db.updateFileMetadata(fileId, record, metadata);
            if (saved) files?.push({ fileId, metadata });
            return saved;
        },
        // 上次保存成功但同步失败时，只补记变更，不重复写入文件。
        repair(fileId, metadata) {
            files?.push({ fileId, metadata });
        },
        async flush() {
            return !files?.length || db.index.recordBatch('batch_add', { files });
        },
    };
}

export function fileRemovals(db) {
    const fileIds = db.index ? [] : null;
    return {
        async remove(fileId, record, options) {
            // 已不存在的记录仍可能有残留索引。条件删除失败则必须保留新记录。
            if (record && !await db.removeFileRecord(fileId, record, options)) return false;
            fileIds?.push(fileId);
            return true;
        },
        async flush() {
            return !fileIds?.length || db.index.recordBatch('batch_remove', { fileIds });
        },
    };
}

export function fileMoves(db) {
    const operations = db.index ? [] : null;
    return {
        async move(originalFileId, newFileId, record, metadata) {
            const confirmed = await db.moveFile(originalFileId, newFileId, record, metadata);
            if (confirmed) operations?.push({ originalFileId, newFileId, metadata });
            return confirmed;
        },
        async flush() {
            return !operations?.length || db.index.recordBatch('batch_move', { operations });
        },
    };
}
