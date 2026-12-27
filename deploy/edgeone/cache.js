// 由构建器注入，避免修改全局对象。动态响应暂不进入共享缓存。
export const caches = {
    default: {
        async match() { return undefined; },
        async put() {},
        async delete() { return false; },
    },
};
