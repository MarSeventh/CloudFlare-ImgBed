import { MaxFileSizeExceededError, parseFormData } from '@remix-run/form-data-parser';

// 网关限制整个请求体为 6 MiB。单文件按十进制 6 MB 计，为 multipart 表单留出空间。
export const uploadLimits = { maxFileSize: 6_000_000, chunked: false };
const maxResponseBytes = 6 * 1024 * 1024;
const responseLimitMessage = 'File response exceeds the 6 MiB limit';

function tooLarge(message = `File exceeds the upload limit of ${uploadLimits.maxFileSize} bytes`) {
    return new Response(message, {
        status: 413,
        headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
    });
}

export async function parseUploadForm(request) {
    // 鉴权和分片清理已在读取正文前完成。
    const { searchParams } = new URL(request.url);
    if (searchParams.get('initChunked') === 'true' || searchParams.get('chunked') === 'true') {
        return tooLarge('Chunked uploads are disabled on this site');
    }
    try {
        // 云函数的 Node 20 原生解析器不兼容 PowerShell 的 -Form。
        return await parseFormData(request, { maxFileSize: uploadLimits.maxFileSize });
    } catch (error) {
        if (error instanceof MaxFileSizeExceededError) return tooLarge();
        throw error;
    }
}

async function readLimitedBlob(message, limit) {
    if (!message.body) return message.blob();
    const chunks = [];
    let size = 0;
    for await (const chunk of message.body) {
        size += chunk.byteLength;
        if (size > limit) return null;
        chunks.push(chunk);
    }
    return new Blob(chunks, { type: message.headers.get('Content-Type') || '' });
}

// WebDAV PUT 直接发送文件，不能只凭客户端声明的长度放行。
export async function readUploadFile(request) {
    if (Number(request.headers.get('Content-Length')) > uploadLimits.maxFileSize) return tooLarge();
    const file = await readLimitedBlob(request, uploadLimits.maxFileSize);
    return file ?? tooLarge();
}

export async function limitFileResponse(request, response) {
    if (!response.ok || !response.body || request.method === 'HEAD') return response;
    const path = new URL(request.url).pathname;
    const readsFile = request.method === 'GET' && /^\/(file|dav|random)(\/|$)/.test(path);
    if (!readsFile && !/^\/api\/fetchRes\/?$/.test(path)) return response;

    // Range 按本次响应长度判断，旧文件仍可分段读取。
    const length = response.headers.get('Content-Length');
    if (length !== null) {
        if (Number(length) <= maxResponseBytes) return response;
        await response.body.cancel();
        return tooLarge(responseLimitMessage);
    }

    // 无长度的流可能超时后静默截断，返回前先确认大小并补齐长度。
    const file = await readLimitedBlob(response, maxResponseBytes);
    if (!file) return tooLarge(responseLimitMessage);
    const result = new Response(file, response);
    result.headers.delete('Transfer-Encoding');
    result.headers.set('Content-Length', String(file.size));
    return result;
}
