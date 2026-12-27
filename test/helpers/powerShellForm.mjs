// .NET MultipartFormDataContent quotes the boundary but leaves token names unquoted.
export function powerShellForm(bytes) {
    const boundary = 'd29638a1-6f1a-4486-8d1b-9d4c030903cf';
    const fileName = '测试 图片.png';
    const encoded = Buffer.from(fileName).toString('base64');
    const body = new Blob([
        `--${boundary}\r\n`,
        'Content-Type: application/octet-stream\r\n',
        'Content-Disposition: form-data; name=file; ' +
            `filename="=?utf-8?B?${encoded}?="; filename*=utf-8''${encodeURIComponent(fileName)}\r\n\r\n`,
        bytes,
        `\r\n--${boundary}\r\n`,
        'Content-Type: text/plain; charset=utf-8\r\n',
        'Content-Disposition: form-data; name=url\r\n\r\n',
        'https://example.invalid/image.png',
        `\r\n--${boundary}--\r\n`,
    ]);
    return {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary="${boundary}"` },
        body,
    };
}
