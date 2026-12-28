// 仅注入边缘函数。跨区域连接远程数据库、存储渠道或代理时，默认 3 秒可能不足。
export function fetch(input, init) {
    return globalThis.fetch(input, {
        ...init,
        eo: { timeoutSetting: { connectTimeout: 10000 } },
    });
}
