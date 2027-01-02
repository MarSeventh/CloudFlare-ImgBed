/* ======== 文件读取工具函数 ======== */

// 判断请求域名是否在允许的域名列表中
export function isDomainAllowed(context) {
    const { Referer, securityConfig, url } = context;

    const allowedDomains = securityConfig.access.allowedDomains;

    if (Referer) {
        try {
            const refererUrl = new URL(Referer);
            if (allowedDomains && allowedDomains.trim() !== '') {
                const domains = allowedDomains.split(',');
                domains.push(url.hostname);// 把自身域名加入白名单

                let isAllowed = domains.some(domain => {
                    let domainPattern = new RegExp(`(^|\\.)${domain.replace('.', '\\.')}$`); // Escape dot in domain
                    return domainPattern.test(refererUrl.hostname);
                });

                if (!isAllowed) {
                    return false;
                }
            }
        } catch (e) {
            return false;
        }
    }

    return true;
}

// 判断请求是否来自公开图库页面 (/browse 或 /browse/*)
export function isFromPublicBrowse(Referer, origin) {
    if (!Referer) return false;
    try {
        const refererUrl = new URL(Referer);
        // 检查是否来自同源的 /browse 或 /browse/* 路径
        if (refererUrl.origin === origin) {
            const pathname = refererUrl.pathname;
            if (pathname === '/browse' || pathname.startsWith('/browse/')) {
                return true;
            }
        }
    } catch (e) {
        return false;
    }
    return false;
}

export const FILE_CACHE_CONTROL = {
    PUBLIC: 'public, max-age=2592000',
    PRIVATE: 'private, max-age=86400',
    NO_STORE: 'private, no-store, max-age=0',
};

// 公共响应头设置函数
export function setCommonHeaders(headers, encodedFileName, fileType, cacheControl = FILE_CACHE_CONTROL.PUBLIC) {
    headers.set('Content-Disposition', `inline; filename="${encodedFileName}"; filename*=UTF-8''${encodedFileName}`);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Vary', 'Range');

    if (fileType) {
        headers.set('Content-Type', fileType);
    }

    headers.set('Cache-Control', cacheControl || FILE_CACHE_CONTROL.PUBLIC);
}

// 设置Range请求相关头部
export function setRangeHeaders(headers, rangeStart, rangeEnd, totalSize) {
    const contentLength = rangeEnd - rangeStart + 1;
    headers.set('Content-Length', contentLength.toString());
    headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
}

// 解析Range请求头：不支持的范围返回 null，不可满足返回 false，其他情况返回闭区间起止位置
export function parseRangeHeader(range, totalSize) {
    if (!range) {
        return null;
    }

    const matches = range.match(/bytes=(\d+)-(\d*)/);
    if (matches) {
        const start = parseInt(matches[1], 10);
        if (start >= totalSize) {
            return false;
        }
        // RFC 7233: 超出文件末尾的 last-byte-pos 截断到最后一个字节
        const end = matches[2] ? Math.min(parseInt(matches[2], 10), totalSize - 1) : totalSize - 1;
        return start > end ? false : { start, end };
    }

    // 后缀范围 bytes=-N 表示最后 N 个字节
    const suffix = range.match(/bytes=-(\d+)/);
    if (suffix) {
        const length = parseInt(suffix[1], 10);
        if (length === 0 || totalSize === 0) {
            return false;
        }
        return { start: Math.max(0, totalSize - length), end: totalSize - 1 };
    }

    return null;
}

// 处理HEAD请求的公共函数
export function handleHeadRequest(headers, etag = null) {
    const responseHeaders = new Headers();

    // 复制关键头部
    responseHeaders.set('Content-Length', headers.get('Content-Length') || '0');
    responseHeaders.set('Content-Type', headers.get('Content-Type') || 'application/octet-stream');
    responseHeaders.set('Content-Disposition', headers.get('Content-Disposition') || 'inline');
    responseHeaders.set('Access-Control-Allow-Origin', headers.get('Access-Control-Allow-Origin') || '*');
    responseHeaders.set('Accept-Ranges', headers.get('Accept-Ranges') || 'bytes');
    responseHeaders.set('Cache-Control', headers.get('Cache-Control') || 'public, max-age=2592000');

    if (etag) {
        responseHeaders.set('ETag', etag);
    }

    return new Response(null, {
        status: 200,
        headers: responseHeaders,
    });
}

const UPSTREAM_FILE_REQUEST_HEADERS = [
    'Range',
    'If-Range',
    'If-Match',
    'If-None-Match',
    'If-Modified-Since',
    'If-Unmodified-Since',
];

function buildUpstreamFileRequestHeaders(requestHeaders) {
    const headers = new Headers();

    for (const headerName of UPSTREAM_FILE_REQUEST_HEADERS) {
        const value = requestHeaders.get(headerName);
        if (value !== null) {
            headers.set(headerName, value);
        }
    }

    return headers;
}

export async function getFileContent(request, targetUrl, max_retries = 2) {
    const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers = buildUpstreamFileRequestHeaders(request.headers);
    let retries = 0;
    while (retries <= max_retries) {
        try {
            const response = await fetch(targetUrl, {
                method,
                headers,
            });
            if (response.ok || response.status === 304) {
                return response;
            } else if (response.status === 404) {
                return new Response('Error: Image Not Found', { status: 404 });
            } else {
                retries++;
            }
        } catch (error) {
            retries++;
        }
    }
    return null;
}

export function isTgChannel(imgRecord) {
    return imgRecord.metadata?.Channel === 'Telegram' || imgRecord.metadata?.Channel === 'TelegramNew';
}

export function isFilePublic(metadata, whiteListMode) {
    if (metadata == null || metadata.ListType === 'White') return true;
    return metadata.ListType !== 'Block' && metadata.Label !== 'adult' && !whiteListMode;
}

// 图片可访问性检查
export async function returnWithCheck(context, imgRecord) {
    const { url, securityConfig } = context;
    const whiteListMode = securityConfig.access.whiteListMode;
    const isAdminPreview = context.fileAccess?.isAdminPreview === true;
    const adminAuthorized = context.fileAccess?.adminAuthResult?.authorized === true;
    const response = new Response('success', { status: 200 });

    if (isAdminPreview && !adminAuthorized) {
        return unauthorizedAdminPreviewResponse();
    }

    if (isAdminPreview) {
        context.fileAccess.cacheControl = FILE_CACHE_CONTROL.PRIVATE;
        return response;
    }

    // 按来源放行的响应不可共享，否则其他站点可能跳过 Referer 检查。
    context.fileAccess.cacheControl = securityConfig.access.allowedDomains?.trim()
        ? FILE_CACHE_CONTROL.NO_STORE
        : FILE_CACHE_CONTROL.PUBLIC;
    const { metadata } = imgRecord;
    if (isFilePublic(metadata, whiteListMode)) return response;
    if (metadata.ListType === 'Block' || metadata.Label === 'adult') return returnBlockImg(url);
    return returnWhiteListImg(url);
}

function unauthorizedAdminPreviewResponse() {
    return new Response('Admin authentication required', {
        status: 401,
        statusText: 'Unauthorized',
        headers: {
            'Content-Type': 'text/plain;charset=UTF-8',
            'Cache-Control': FILE_CACHE_CONTROL.NO_STORE,
        },
    });
}

export async function return404(url) {
    const Img404 = await fetch(url.origin + "/static/media/404.png");
    if (!Img404.ok) {
        return new Response('Error: Image Not Found',
            {
                status: 404,
                headers: {
                    "Cache-Control": FILE_CACHE_CONTROL.NO_STORE
                }
            }
        );
    } else {
        return new Response(Img404.body, {
            status: 404,
            headers: {
                "Content-Type": "image/png",
                "Content-Disposition": "inline",
                "Cache-Control": FILE_CACHE_CONTROL.NO_STORE,
            },
        });
    }
}

export async function returnBlockImg(url) {
    const blockImg = await fetch(url.origin + "/static/media/BlockImg.png");
    if (!blockImg.ok) {
        return new Response(null, {
            status: 302,
            headers: {
                "Location": url.origin + "/blockimg",
                "Cache-Control": FILE_CACHE_CONTROL.NO_STORE
            }
        })
    } else {
        return new Response(blockImg.body, {
            status: 403,
            headers: {
                "Content-Type": "image/png",
                "Content-Disposition": "inline",
                "Cache-Control": FILE_CACHE_CONTROL.NO_STORE,
            },
        });
    }
}

export async function returnWhiteListImg(url) {
    const WhiteListImg = await fetch(url.origin + "/static/media/WhiteListOn.png");
    if (!WhiteListImg.ok) {
        return new Response(null, {
            status: 302,
            headers: {
                "Location": url.origin + "/whiteliston",
                "Cache-Control": FILE_CACHE_CONTROL.NO_STORE
            }
        })
    } else {
        return new Response(WhiteListImg.body, {
            status: 403,
            headers: {
                "Content-Type": "image/png",
                "Content-Disposition": "inline",
                "Cache-Control": FILE_CACHE_CONTROL.NO_STORE,
            },
        });
    }
}
