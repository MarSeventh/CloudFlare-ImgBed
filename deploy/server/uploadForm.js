import { parseFormData } from '@remix-run/form-data-parser';

// PowerShell 的 -Form 会发送未加引号的字段名，同时提供 filename 和 UTF-8 filename*。
// 部分 Node.js 版本无法解析这种格式。只替换当前请求的方法，仍由上传接口在鉴权后读取正文。
export function prepareUploadForm(request, pathname) {
    if (request.method !== 'POST' || (pathname !== '/upload' && pathname !== '/upload/')) return;
    const contentType = request.headers.get('content-type') || '';
    if (!/^multipart\/form-data\s*(?:;|$)/i.test(contentType)) return;

    // 解析库默认限制为 2 MiB，保留现有平台和存储渠道的大小限制。
    // @hono/node-server 的 Request 原型将 formData 设为只读，直接赋值会抛出 TypeError。
    Object.defineProperty(request, 'formData', {
        value: () => parseFormData(request, { maxFileSize: Infinity }),
        configurable: true,
        writable: true,
    });
}
