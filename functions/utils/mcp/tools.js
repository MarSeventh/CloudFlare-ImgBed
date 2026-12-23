import { onRequest as upload } from '../../upload/index.js';
import { onRequest as listFiles } from '../../api/manage/list.js';
import { onRequest as deleteFile } from '../../api/manage/delete/[[path]].js';
import { onRequest as deleteFiles } from '../../api/manage/delete/batch.js';
import { onRequest as updateMetadata } from '../../api/manage/metadata/[[path]].js';
import { onRequest as renameFile } from '../../api/manage/rename/[[path]].js';
import { onRequest as moveFile } from '../../api/manage/move/[[path]].js';
import { onRequest as fileTags } from '../../api/manage/tags/[[path]].js';
import { onRequest as listTags } from '../../api/manage/tags/autocomplete.js';
import { onRequest as listChannels } from '../../api/channels.js';
import { onRequestGet as directoryTree } from '../../api/directoryTree.js';
import { onRequest as getQuota } from '../../api/manage/quota.js';
import { onRequest as randomFile } from '../../random/index.js';
import { sanitizeUploadFolder } from '../../upload/uploadTools.js';
import { authenticate, AUTH_SCOPE } from '../auth/authCore.js';
import { getDatabase } from '../databaseAdapter.js';
import { isExpired, isMissingRecord } from '../fileExpiryHelpers.js';
import { isFileId } from '../fileId.js';
import { createMetadataViewContext, serializeFileRecordForManagement } from '../metadata/metadataView.js';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_CHANNELS = new Set(['telegram', 'cfr2', 's3', 'discord', 'huggingface', 'webdav', 'external']);
const RETURN_FORMATS = new Set(['full', 'default']);
const ORIENTATIONS = new Set(['landscape', 'portrait', 'square', 'auto']);
const RANDOM_TYPES = new Set(['url', 'path']);

class ToolInputError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ToolInputError';
    }
}

const FORWARDED_HEADERS = [
    'authorization', 'cookie', 'authcode', 'referer', 'cf-connecting-ip',
    'x-forwarded-for', 'x-real-ip', 'user-agent',
];

const STRING = { type: 'string' };
const BOOLEAN = { type: 'boolean' };
const INTEGER = { type: 'integer' };
const STRINGS = { type: 'array', items: STRING };
const MULTI_FILTER = { anyOf: [STRING, STRINGS], description: 'An array or a comma-separated string.' };
const FILE_ID = { type: 'string', description: 'File ID including its directory, without the /file/ prefix.' };

const LIST_FILTERS = {
    dir: STRING,
    search: STRING,
    start: INTEGER,
    count: INTEGER,
    recursive: BOOLEAN,
    fileType: MULTI_FILTER,
    channel: MULTI_FILTER,
    channelName: MULTI_FILTER,
    includeTags: MULTI_FILTER,
    excludeTags: MULTI_FILTER,
    listType: MULTI_FILTER,
    accessStatus: MULTI_FILTER,
    label: MULTI_FILTER,
};
const UPLOAD_OPTIONS = [
    'uploadChannel', 'channelName', 'uploadFolder', 'uploadNameType', 'autoRetry', 'serverCompress',
];

function select(args, keys) {
    return Object.fromEntries(keys.map(key => [key, args[key]]));
}

// File tools share the database with settings, sessions and index records.
function normalizeFileId(fileId, fieldName = 'fileId') {
    if (typeof fileId !== 'string' || !fileId.trim()) {
        throw new ToolInputError(`${fieldName} is required.`);
    }
    const normalized = fileId.trim().replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
    if (normalized.includes(',') || !isFileId(normalized)) {
        throw new ToolInputError('Invalid file ID.');
    }
    return normalized;
}

const MAX_DATA_URL_HEADER_CHARS = 256;

function decodeBase64(contentBase64, maxBytes) {
    const maxBase64Chars = Math.ceil(maxBytes / 3) * 4;
    const maxRawChars = maxBase64Chars + Math.max(64, Math.ceil(maxBase64Chars * 0.1));
    if (contentBase64.length > maxRawChars + MAX_DATA_URL_HEADER_CHARS) {
        throw new ToolInputError(`contentBase64 exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    const dataUrl = /^data:([^,]{0,255});base64,/i.exec(contentBase64);
    const raw = dataUrl ? contentBase64.slice(dataUrl[0].length) : contentBase64;
    if (raw.length > maxRawChars) {
        throw new ToolInputError(`contentBase64 exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    const normalized = /[\t\n\f\r ]/.test(raw) ? raw.replace(/[\t\n\f\r ]+/g, '') : raw;
    const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
    const estimatedBytes = Math.floor(normalized.length * 3 / 4) - padding;
    if (estimatedBytes > maxBytes) {
        throw new ToolInputError(`contentBase64 exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    let binary;
    try {
        binary = atob(normalized);
    } catch {
        throw new ToolInputError('contentBase64 is not valid base64.');
    }
    if (binary.length > maxBytes) {
        throw new ToolInputError(`contentBase64 exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, mimeType: dataUrl?.[1] };
}

function route(handler, method, pathname, prepare = () => ({})) {
    return (context, args) => {
        const params = {};
        const url = new URL(pathname, context.request.url);
        if (pathname.endsWith('/')) {
            const fileId = normalizeFileId(args.fileId);
            params.path = fileId.split('/').map(encodeURIComponent);
            url.pathname += params.path.join('/');
        }

        let { query = {}, body } = prepare(args);
        for (const [key, value] of Object.entries(query)) {
            if (value != null) url.searchParams.set(key, value);
        }
        const authCode = new URL(context.request.url).searchParams.get('authCode');
        if (authCode !== null) url.searchParams.set('authCode', authCode);

        const headers = new Headers();
        for (const name of FORWARDED_HEADERS) {
            const value = context.request.headers.get(name);
            if (value !== null) headers.set(name, value);
        }
        if (body !== undefined && !(body instanceof FormData)) {
            headers.set('Content-Type', 'application/json');
            body = JSON.stringify(body);
        }

        const { env, waitUntil, data } = context;
        const request = new Request(url, { method, headers, body });
        return handler({ request, env, waitUntil, data, params });
    };
}

function createUploadRequest(maxUploadBytes) {
    return function uploadRequest(args) {
        const { fileName, contentBase64, externalUrl, uploadChannel, mimeType, returnFormat } = args;
        if (typeof fileName !== 'string' || !fileName) throw new ToolInputError('fileName is required.');
        if (mimeType !== undefined && typeof mimeType !== 'string') {
            throw new ToolInputError('mimeType must be a string.');
        }
        if (uploadChannel !== undefined && !UPLOAD_CHANNELS.has(uploadChannel)) {
            throw new ToolInputError(`uploadChannel must be one of: ${[...UPLOAD_CHANNELS].join(', ')}.`);
        }
        if (returnFormat !== undefined && !RETURN_FORMATS.has(returnFormat)) {
            throw new ToolInputError(`returnFormat must be one of: ${[...RETURN_FORMATS].join(', ')}.`);
        }

        const body = new FormData();
        if (uploadChannel === 'external') {
            // The upload handler reads a File for metadata even for an external link.
            body.set('file', new File([], fileName, { type: mimeType ?? '' }));
            if (typeof externalUrl === 'string' && externalUrl) body.set('url', externalUrl);
        } else {
            if (typeof contentBase64 !== 'string') throw new ToolInputError('contentBase64 is required.');
            const { bytes, mimeType: dataUrlMimeType } = decodeBase64(contentBase64, maxUploadBytes);
            body.set('file', new File([bytes], fileName, { type: mimeType ?? dataUrlMimeType ?? '' }));
        }

        return {
            body,
            query: {
                ...select(args, UPLOAD_OPTIONS),
                returnFormat: returnFormat ?? 'full',
                expire: args.expiry,
                responseFormat: 'object',
            },
        };
    };
}

async function getFileInfo({ env }, args) {
    const id = normalizeFileId(args.fileId);
    const db = getDatabase(env);
    const record = await db.getWithMetadata(id);
    if (isMissingRecord(record) || !record.metadata || isExpired(record.metadata)) {
        return new Response('File not found.', { status: 404 });
    }
    const view = await createMetadataViewContext(db, env);
    return Response.json(await serializeFileRecordForManagement(db, env, { id, metadata: record.metadata }, view));
}

function textResult(text, isError = false) {
    return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

const ADMIN_ACCESS = permission => ({ authScope: AUTH_SCOPE.ADMIN, requiredPermission: permission });
const USER_ACCESS = permission => ({ authScope: AUTH_SCOPE.USER, requiredPermission: permission });
const EITHER_ACCESS = { authScope: AUTH_SCOPE.EITHER, requiredPermission: null };

export function createMcpTools({ authenticate: injectedAuth, handlers = {}, maxUploadBytes = MAX_UPLOAD_BYTES } = {}) {
    const routes = {
        upload, listFiles, getFileInfo, deleteFile, deleteFiles, updateMetadata, renameFile,
        moveFile, fileTags, listTags, listChannels, directoryTree, getQuota, randomFile, ...handlers,
    };

    function tool(description, properties, required, run, access = null) {
        return {
            description,
            inputSchema: { type: 'object', properties, required, additionalProperties: false },
            access,
            async call(context, args, options = {}) {
                try {
                    if (access) {
                        const checkAuth = options.authenticate ?? injectedAuth ?? authenticate;
                        let authorized;
                        try {
                            ({ authorized } = await checkAuth({
                                env: context.env,
                                request: context.request,
                                url: new URL(context.request.url),
                                requiredPermission: access.requiredPermission,
                                authScope: access.authScope,
                                throwOnError: true,
                            }));
                        } catch (error) {
                            console.error('MCP tool authentication unavailable:', error);
                            return textResult('Authentication service unavailable', true);
                        }
                        if (!authorized) return textResult('Unauthorized: You need to login', true);
                    }
                    const response = await run(context, args);
                    const text = await response.text();
                    if (response.ok) return textResult(text);
                    if (response.status >= 500) {
                        console.error(`MCP tool upstream HTTP ${response.status}:`, text);
                        return textResult('Internal tool error.', true);
                    }
                    return textResult(`HTTP ${response.status}: ${text}`, true);
                } catch (error) {
                    if (error instanceof ToolInputError) {
                        return textResult(error.message, true);
                    }
                    console.error('MCP tool execution failed:', error);
                    return textResult('Internal tool error.', true);
                }
            },
        };
    }

    return {
        upload_file: tool('Upload a base64-encoded file or register an external file URL.', {
            fileName: STRING,
            contentBase64: { type: 'string', description: 'Base64 or a base64 data URL. Required for storage channels.' },
            externalUrl: { type: 'string', description: 'File URL required when uploadChannel is external.' },
            mimeType: STRING,
            uploadChannel: { type: 'string', enum: [...UPLOAD_CHANNELS] },
            channelName: STRING,
            uploadFolder: STRING,
            uploadNameType: STRING,
            returnFormat: { type: 'string', enum: [...RETURN_FORMATS], default: 'full' },
            autoRetry: BOOLEAN,
            serverCompress: BOOLEAN,
            expiry: { type: 'string', description: 'A configured expiry option, such as 7d or forever.' },
        }, ['fileName'], route(routes.upload, 'POST', '/upload', createUploadRequest(maxUploadBytes)), USER_ACCESS('upload')),

        list_files: tool('List files and directories with optional filters and pagination.', LIST_FILTERS, [],
            route(routes.listFiles, 'GET', '/api/manage/list', args => ({
                query: {
                    ...select(args, Object.keys(LIST_FILTERS)),
                    // The list route decodes the search value a second time.
                    search: args.search == null ? undefined : encodeURIComponent(args.search),
                },
            })), ADMIN_ACCESS('list')),

        get_file_info: tool('Get management metadata for a single file.', { fileId: FILE_ID }, ['fileId'],
            routes.getFileInfo, ADMIN_ACCESS('list')),

        delete_file: tool('Delete a single file.', { fileId: FILE_ID }, ['fileId'],
            route(routes.deleteFile, 'DELETE', '/api/manage/delete/'), ADMIN_ACCESS('delete')),

        delete_files: tool('Delete multiple files and report the result for each ID.', { fileIds: STRINGS }, ['fileIds'],
            route(routes.deleteFiles, 'POST', '/api/manage/delete/batch', ({ fileIds }) => {
                if (!Array.isArray(fileIds)) {
                    throw new ToolInputError('fileIds must be an array of strings.');
                }
                return { body: { fileIds: fileIds.map(id => normalizeFileId(id)) } };
            }), ADMIN_ACCESS('delete')),

        update_file_metadata: tool('Update a file display name, MIME type or expiry.', {
            fileId: FILE_ID,
            fileName: STRING,
            fileType: STRING,
            expiresAt: { type: ['integer', 'null'], description: 'Unix time in milliseconds, or null to remove expiry.' },
        }, ['fileId'], route(routes.updateMetadata, 'PATCH', '/api/manage/metadata/', ({ fileName, fileType, expiresAt }) => ({
            body: { FileName: fileName, FileType: fileType, ExpiresAt: expiresAt },
        })), ADMIN_ACCESS('manage')),

        rename_file: tool('Change a file ID to the supplied new ID.', { fileId: FILE_ID, newFileId: FILE_ID },
            ['fileId', 'newFileId'], route(routes.renameFile, 'POST', '/api/manage/rename/', ({ newFileId }) => {
                const normalized = normalizeFileId(newFileId, 'newFileId');
                if (!isFileId(sanitizeUploadFolder(normalized))) {
                    throw new ToolInputError('Invalid file ID.');
                }
                return { body: { newFileId: normalized } };
            }), ADMIN_ACCESS('manage')),

        move_file: tool('Move a file into a destination directory while keeping its basename.', {
            fileId: FILE_ID,
            dist: { type: 'string', description: 'Destination directory. Use an empty string for the root.' },
        }, ['fileId', 'dist'], route(routes.moveFile, 'POST', '/api/manage/move/', ({ dist }) => {
            if (typeof dist !== 'string') {
                throw new ToolInputError('dist is required and must be a string.');
            }
            return { query: { dist } };
        }), ADMIN_ACCESS('manage')),

        get_file_tags: tool('Get the tags on a single file.', { fileId: FILE_ID }, ['fileId'],
            route(routes.fileTags, 'GET', '/api/manage/tags/'), ADMIN_ACCESS('manage')),

        update_file_tags: tool('Replace, add or remove tags on a single file.', {
            fileId: FILE_ID,
            tags: STRINGS,
            action: { type: 'string', enum: ['set', 'add', 'remove'], default: 'set' },
        }, ['fileId', 'tags'], route(routes.fileTags, 'POST', '/api/manage/tags/', ({ tags, action }) => ({
            body: { tags, action },
        })), ADMIN_ACCESS('manage')),

        list_tags: tool('List indexed tags, optionally filtered by prefix.', { prefix: STRING, limit: INTEGER }, [],
            route(routes.listTags, 'GET', '/api/manage/tags/autocomplete', ({ prefix, limit }) => ({
                query: { prefix, limit },
            })), ADMIN_ACCESS('manage')),

        list_channels: tool('List upload channel names and types.', { includeDisabled: BOOLEAN }, [],
            route(routes.listChannels, 'GET', '/api/channels', ({ includeDisabled }) => ({
                query: { includeDisabled },
            })), EITHER_ACCESS),

        get_directory_tree: tool('Get the indexed directory tree.', {}, [],
            route(routes.directoryTree, 'GET', '/api/directoryTree'), EITHER_ACCESS),

        get_quota: tool('Get indexed storage usage and file counts by channel.', {}, [],
            route(routes.getQuota, 'GET', '/api/manage/quota'), ADMIN_ACCESS('manage')),

        get_random_file: tool('Get a random file URL or relative path from an allowed directory.', {
            dir: STRING,
            content: MULTI_FILTER,
            orientation: { type: 'string', enum: [...ORIENTATIONS] },
            type: { type: 'string', enum: [...RANDOM_TYPES], default: 'url' },
        }, [], route(routes.randomFile, 'GET', '/random', ({ dir, content, orientation, type = 'url' }) => {
            if (!RANDOM_TYPES.has(type)) throw new ToolInputError('Random file type must be url or path.');
            if (orientation !== undefined && !ORIENTATIONS.has(orientation)) {
                throw new ToolInputError(`orientation must be one of: ${[...ORIENTATIONS].join(', ')}.`);
            }
            return { query: { dir, content, orientation, type } };
        }), EITHER_ACCESS),
    };
}
