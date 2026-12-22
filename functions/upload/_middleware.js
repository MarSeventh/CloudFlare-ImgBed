import { errorHandling, telemetryData, checkDatabaseConfig } from '../utils/middleware';
import { fetchSecurityConfig } from '../utils/sysConfig';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

// OPTIONS 预检请求处理
async function handleOptions(context) {
    if (context.request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: corsHeaders
        });
    }
    return context.next();
}

async function uploadTelemetry(context) {
    const securityConfig = await fetchSecurityConfig(context.env);
    context.data.securityConfig = securityConfig;
    // 上传请求头和 Cloudflare 提供的请求信息可能包含上传者的 IP 和位置。
    if (!securityConfig.upload.recordUploadIp) return context.next();
    return errorHandling(context);
}

export const onRequest = [checkDatabaseConfig, handleOptions, uploadTelemetry, telemetryData];
