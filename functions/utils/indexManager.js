import { getDatabase } from './databaseAdapter.js';

export async function readIndex(context, options = {}) {
    try {
        return await getDatabase(context.env, context).queryFiles(options);
    } catch (error) {
        console.error('Error reading file list:', error);
        return { success: false, error: error.message, files: [], directories: [], returnedCount: 0 };
    }
}

export async function getIndexInfo(context, options = {}) {
    const db = getDatabase(context.env, context);
    try {
        const stats = await db.getFileStats(options);
        return { ...stats, databaseType: db.type };
    } catch (error) {
        console.error('Error getting index info:', error);
        return { success: false, databaseType: db.type, error: 'Index unavailable' };
    }
}

export async function getIndexMeta(context, options) {
    try {
        return await getDatabase(context.env).getFileMeta(options);
    } catch (error) {
        return { success: false, error: error.message };
    }
}

export async function getDirectoryTree(context) {
    const directories = await getDatabase(context.env, context).listDirectories();
    return buildTree(directories);
}

function buildTree(directories) {
    // 创建根节点
    const root = {
        name: "/",
        path: "",
        children: []
    };

    // 如果没有目录，返回仅包含根节点的空树
    if (!directories || directories.length === 0) {
        return root;
    }

    // 使用 Map 存储已创建的节点，key 为路径
    const nodeMap = new Map();
    nodeMap.set("", root);

    // 对目录进行排序，确保父目录在子目录之前处理
    const sortedDirs = [...directories].sort();

    for (const dirPath of sortedDirs) {
        // 跳过空路径（根目录已创建）
        if (!dirPath) continue;

        // 规范化路径：确保以 / 结尾
        const normalizedPath = dirPath.endsWith('/') ? dirPath : dirPath + '/';

        // 如果节点已存在，跳过
        if (nodeMap.has(normalizedPath)) continue;

        // 分割路径获取各级目录名
        const parts = normalizedPath.split('/').filter(part => part !== '');

        // 逐级创建节点
        let currentPath = "";
        let parentNode = root;

        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            currentPath = currentPath + part + '/';

            // 检查当前路径的节点是否已存在
            if (nodeMap.has(currentPath)) {
                parentNode = nodeMap.get(currentPath);
            } else {
                // 创建新节点
                const newNode = {
                    name: part,
                    path: currentPath,
                    children: []
                };

                // 添加到父节点的 children 中
                parentNode.children.push(newNode);

                // 存储到 Map 中
                nodeMap.set(currentPath, newNode);

                // 更新父节点引用
                parentNode = newNode;
            }
        }
    }

    // 对每个节点的 children 按名称排序
    const sortChildren = (node) => {
        node.children.sort((a, b) => a.name.localeCompare(b.name));
        node.children.forEach(sortChildren);
    };
    sortChildren(root);

    return root;
}
