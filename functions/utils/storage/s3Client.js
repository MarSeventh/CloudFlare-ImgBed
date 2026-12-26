import { CopyObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

export function isHuggingFaceS3(endpoint) {
    return /^https:\/\/(?:[\w-]+\.)?s3\.hf\.co(?:\/|$)/i.test(endpoint);
}

export function normalizeS3UserAgent(value) {
    if (value == null) return '';
    if (typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) {
        throw new Error('S3 User-Agent must contain printable ASCII characters only');
    }
    return value.trim();
}

// All S3 operations share channel settings, including providers that bind keys to a client UA.
export function createS3Client(channel, options = {}) {
    const userAgent = normalizeS3UserAgent(channel.userAgent);
    const hf = isHuggingFaceS3(channel.endpoint);
    const client = new S3Client({
        region: hf ? 'us-east-1' : channel.region || 'auto',
        endpoint: channel.endpoint,
        credentials: {
            accessKeyId: channel.accessKeyId,
            secretAccessKey: channel.secretAccessKey,
        },
        forcePathStyle: hf || channel.pathStyle || false,
        ...(hf && {
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
            // Workers 自动跟随跳转会转发原请求的签名头。
            requestHandler: { requestInit: () => ({ redirect: 'manual' }) },
        }),
        ...options,
    });

    if (userAgent) {
        // customUserAgent appends to the SDK UA; these providers require replacing it.
        client.middlewareStack.addRelativeTo((next) => async (args) => {
            args.request.headers['user-agent'] = userAgent;
            return next(args);
        }, {
            name: 'channelUserAgentMiddleware',
            relation: 'after',
            toMiddleware: 'getUserAgentMiddleware',
        });
    }
    return client;
}

// CopySource 放在请求头中，逐段编码文件名并保留目录分隔符。
export function copyS3Object(client, bucket, source, destination) {
    const encodedKey = source.split('/').map(encodeURIComponent).join('/');
    return client.send(new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `/${bucket}/${encodedKey}`,
        Key: destination,
    }));
}

// 直读和 CDN 回源统一返回流式响应，供文件预览和 AI 读取复用。
export async function readS3Object(client, channel, command, signal) {
    try {
        const result = await client.send(command, { abortSignal: signal });
        const headers = new Headers();
        if (result.ContentLength != null) headers.set('Content-Length', String(result.ContentLength));
        if (result.ContentRange) headers.set('Content-Range', result.ContentRange);
        const body = result.Body?.transformToWebStream?.() ?? result.Body;
        return new Response(body, { status: result.$metadata.httpStatusCode, headers });
    } catch (error) {
        const status = error.$metadata?.httpStatusCode;
        if (status === 416) {
            const contentRange = error.$response?.headers?.['content-range'];
            return new Response(null, { status, headers: contentRange ? { 'Content-Range': contentRange } : {} });
        }
        // HF 返回临时下载地址，跳转时只保留 Range，不向 CDN 转发 S3 签名。
        const location = error.$response?.headers?.location;
        if (status !== 302 || !isHuggingFaceS3(channel.endpoint) || !location?.startsWith('https://')) {
            throw error;
        }
        const headers = new Headers({ 'Accept-Encoding': 'identity' });
        if (command.input.Range) headers.set('Range', command.input.Range);
        const method = command instanceof HeadObjectCommand ? 'HEAD' : 'GET';
        return fetch(location, { method, headers, signal });
    }
}
