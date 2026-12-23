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
import { authenticate, AUTH_SCOPE } from '../auth/authCore.js';
import { getDatabase } from '../databaseAdapter.js';
import { isExpired, isMissingRecord } from '../fileExpiryHelpers.js';
import { createMetadataViewContext, serializeFileRecordForManagement } from '../metadata/metadataView.js';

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
function rejectSettingsKey(fileId) {
    if (typeof fileId === 'string' && /^\/*manage@/.test(fileId.trim())) {
        throw new Error('Invalid file ID.');
    }
}

function requireFileId(fileId) {
    if (typeof fileId !== 'string' || !fileId.trim()) throw new Error('fileId is required.');
    rejectSettingsKey(fileId);
    return fileId;
}

function route(handler, method, pathname, prepare = () => ({})) {
    return (context, args) => {
        const params = {};
        const url = new URL(pathname, context.request.url);
        if (pathname.endsWith('/')) {
            params.path = requireFileId(args.fileId).split('/').filter(Boolean).map(encodeURIComponent);
            if (params.path.length === 0) throw new Error('fileId is required.');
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

function uploadRequest(args) {
    const { fileName, contentBase64, externalUrl, uploadChannel, mimeType } = args;
    if (typeof fileName !== 'string' || !fileName) throw new Error('fileName is required.');

    const body = new FormData();
    if (uploadChannel === 'external') {
        // The upload handler reads a File for metadata even for an external link.
        body.set('file', new File([], fileName, { type: mimeType ?? '' }));
        if (typeof externalUrl === 'string' && externalUrl) body.set('url', externalUrl);
    } else {
        if (typeof contentBase64 !== 'string') throw new Error('contentBase64 is required.');
        const dataUrl = /^data:([^,]*);base64,/i.exec(contentBase64);
        const base64 = dataUrl ? contentBase64.slice(dataUrl[0].length) : contentBase64;
        const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
        body.set('file', new File([bytes], fileName, { type: mimeType ?? dataUrl?.[1] ?? '' }));
    }

    return {
        body,
        query: {
            ...select(args, UPLOAD_OPTIONS),
            returnFormat: args.returnFormat ?? 'full',
            expire: args.expiry,
            responseFormat: 'object',
        },
    };
}

async function getFileInfo({ env }, args) {
    const id = requireFileId(args.fileId);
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

export function createMcpTools({ authenticate: checkAuth = authenticate, handlers = {} } = {}) {
    const routes = {
        upload, listFiles, getFileInfo, deleteFile, deleteFiles, updateMetadata, renameFile,
        moveFile, fileTags, listTags, listChannels, directoryTree, getQuota, randomFile, ...handlers,
    };

    function tool(description, properties, required, run, access = null) {
        return {
            description,
            inputSchema: { type: 'object', properties, required, additionalProperties: false },
            access,
            async call(context, args) {
                try {
                    if (access?.authScope === AUTH_SCOPE.ADMIN) {
                        let authorized;
                        try {
                            ({ authorized } = await checkAuth({
                                env: context.env,
                                request: context.request,
                                requiredPermission: access.requiredPermission,
                                authScope: AUTH_SCOPE.ADMIN,
                            }));
                        } catch (error) {
                            console.error('MCP tool authentication unavailable:', error);
                            return textResult('Authentication service unavailable', true);
                        }
                        if (!authorized) return textResult('Unauthorized: You need to login', true);
                    }
                    const response = await run(context, args);
                    const text = await response.text();
                    return response.ok ? textResult(text) : textResult(`HTTP ${response.status}: ${text}`, true);
                } catch (error) {
                    return textResult(String(error?.message ?? error), true);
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
            uploadChannel: { type: 'string', enum: ['telegram', 'cfr2', 's3', 'discord', 'huggingface', 'webdav', 'external'] },
            channelName: STRING,
            uploadFolder: STRING,
            uploadNameType: STRING,
            returnFormat: { type: 'string', enum: ['full', 'default'], default: 'full' },
            autoRetry: BOOLEAN,
            serverCompress: BOOLEAN,
            expiry: { type: 'string', description: 'A configured expiry option, such as 7d or forever.' },
        }, ['fileName'], route(routes.upload, 'POST', '/upload', uploadRequest), USER_ACCESS('upload')),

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
                if (Array.isArray(fileIds)) fileIds.forEach(rejectSettingsKey);
                return { body: { fileIds } };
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
            ['fileId', 'newFileId'], route(routes.renameFile, 'POST', '/api/manage/rename/', ({ newFileId }) => ({
                body: { newFileId },
            })), ADMIN_ACCESS('manage')),

        move_file: tool('Move a file into a destination directory while keeping its basename.', {
            fileId: FILE_ID,
            dist: { type: 'string', description: 'Destination directory. Use an empty string for the root.' },
        }, ['fileId', 'dist'], route(routes.moveFile, 'POST', '/api/manage/move/', ({ dist }) => ({
            query: { dist },
        })), ADMIN_ACCESS('manage')),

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
            }))),

        get_directory_tree: tool('Get the indexed directory tree.', {}, [],
            route(routes.directoryTree, 'GET', '/api/directoryTree')),

        get_quota: tool('Get indexed storage usage and file counts by channel.', {}, [],
            route(routes.getQuota, 'GET', '/api/manage/quota'), ADMIN_ACCESS('manage')),

        get_random_file: tool('Get a random file URL or relative path from an allowed directory.', {
            dir: STRING,
            content: MULTI_FILTER,
            orientation: { type: 'string', enum: ['landscape', 'portrait', 'square', 'auto'] },
            type: { type: 'string', enum: ['url', 'path'], default: 'url' },
        }, [], route(routes.randomFile, 'GET', '/random', ({ dir, content, orientation, type = 'url' }) => {
            if (type !== 'url' && type !== 'path') throw new Error('Random file type must be url or path.');
            return { query: { dir, content, orientation, type } };
        })),
    };
}
