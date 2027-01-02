import { getDatabase } from '../functions/utils/databaseAdapter.js';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import * as responses from '../functions/utils/apiResponse.js';
import { png } from './helpers/files.js';
import { sqliteDatabase } from './helpers/database.js';

describe('upload', () => {
    let db, tools, mocks, storage, waits;

    beforeEach(async () => {
        db = memoryDatabase();
        storage = {};
        waits = [];
        tools = await loadFunction('functions/upload/uploadTools.js', { getDatabase: () => db });
        const { UnauthorizedResponse } = await loadFunction('functions/utils/auth/userAuth.js');
        mocks = {
            ...tools,
            ...responses,
            getDatabase: () => getDatabase({ img_url: db }),
            fetchSecurityConfig: async () => ({ upload: { moderate: { enabled: false }, recordUploadIp: true } }),
            fetchUploadConfig: async () => ({
                cfr2: { channels: [{ name: 'mock' }] },
                telegram: { channels: [{ name: 'mock', botToken: 'mock', chatId: 'mock' }], loadBalance: { enabled: false } },
                s3: { channels: [{ name: 'mock', bucketName: 'mock' }], loadBalance: { enabled: false } },
                webdav: { channels: [{ name: 'mock', baseUrl: 'https://storage.invalid' }] },
                huggingface: { channels: [{ name: 'mock', token: 'mock', repo: 'mock/repo', isPrivate: true }] },
            }),
            fetchPageConfig: async () => ({ config: [] }),
            userAuthCheck: async () => true,
            UnauthorizedResponse,
            moderateContent: async () => 'None',
            endUpload: async () => {},
            resolveUploadExpiry: async () => ({ expiresAt: null }),
            createS3Client: () => ({ async send(command) {
                if (command.kind === 'put' || command.kind === 'create') storage.contentType = command.input.ContentType;
                return { UploadId: 'multipart', ETag: 'etag' };
            } }),
            PutObjectCommand: class { constructor(input) { this.kind = 'put'; this.input = input; } },
            CreateMultipartUploadCommand: class { constructor(input) { this.kind = 'create'; this.input = input; } },
            UploadPartCommand: class { constructor(input) { this.kind = 'part'; this.input = input; } },
            CompleteMultipartUploadCommand: class { constructor(input) { this.kind = 'complete'; this.input = input; } },
            TelegramAPI: class {
                async sendFile(file, chat, method) { storage.method = method; storage.fileName = file.name; return {}; }
                getFileInfo() { return { file_id: 'mock-id', file_size: 24 }; }
                async getFilePath() { return 'mock-path'; }
            },
            WebDAVAPI: class { async putFile(id, file, type) { storage.contentType = type; } },
            HuggingFaceAPI: class {
                async getLfsUploadInfo() { return {}; }
                async commitLfsFile() { return {}; }
            },
        };
    });

    function context(url, body) {
        return {
            request: new Request(url, { method: 'POST', body }),
            url: new URL(url),
            env: { img_r2: {
                async put(id, file, options) { storage.contentType = options.httpMetadata.contentType; },
                async createMultipartUpload(id, options) { storage.contentType = options.httpMetadata.contentType; return { uploadId: 'multipart' }; },
                resumeMultipartUpload() { return { async uploadPart() { return { etag: 'etag' }; }, async complete() {} }; },
            } },
            waitUntil(promise) { waits.push(promise); },
            securityConfig: { upload: { moderate: { enabled: false } } },
        };
    }

    // 分块处理函数直接接收上传入口已解析的表单。
    function chunkContext(url, formdata) {
        return { ...context(url), formdata };
    }

    it('requires upload permission before parsing a file or writing to storage', async () => {
        const route = await loadFunction('functions/upload/index.js', {
            ...mocks,
            userAuthCheck: async (env, url, request, permission) => {
                assert.equal(permission, 'upload');
                return false;
            },
        });
        const ctx = context('https://test/upload?uploadChannel=cfr2');
        ctx.data = { parseUploadForm: () => assert.fail('Read the body before authentication') };
        const response = await route.onRequest(ctx);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.equal(db.records.size, 0);
        assert.deepEqual(storage, {});
    });

    it('enforces IP blocks even when recording is off, including both stages of direct upload', async () => {
        await db.put('manage@blockipList', '192.0.2.1');
        mocks.fetchSecurityConfig = async () => ({ upload: { recordUploadIp: false } });
        for (const path of ['index', 'huggingface/getUploadUrl', 'huggingface/commitUpload']) {
            const route = await loadFunction(`functions/upload/${path}.js`, mocks);
            const ctx = context(`https://test/upload/${path}`);
            ctx.request.headers.set('CF-Connecting-IP', '192.0.2.1');
            const response = await (route.onRequest || route.onRequestPost)(ctx);
            assert.equal(response.status, 403);
        }
        assert.deepEqual([...db.records.keys()], ['manage@blockipList']);
        assert.deepEqual(storage, {});
    });

    it('only sends and stores the uploader IP when allowed by the saved settings', async () => {
        const security = await loadFunction('functions/api/manage/sysConfig/security.js', {
            getDatabase: () => db, normalizeSessionMaxAgeDays: days => days,
        });
        const requests = [];
        const ipTools = await loadFunction('functions/upload/uploadTools.js', {}, {
            fetch: async url => {
                requests.push(url);
                return Response.json({ city: 'London' });
            },
        });
        const route = await loadFunction('functions/upload/index.js', {
            ...mocks, getUploadIpMetadata: ipTools.getUploadIpMetadata,
            fetchSecurityConfig: () => security.getSecurityConfig(db, {}),
        });
        async function save(upload) {
            const response = await security.onRequest(context('https://test/api/manage/sysConfig/security', JSON.stringify({ upload })));
            assert.equal(response.status, 200);
        }
        async function upload() {
            const form = new FormData();
            form.set('file', new File([png()], 'photo.png'));
            const ctx = context('https://test/upload?uploadChannel=cfr2', form);
            ctx.request.headers.set('CF-Connecting-IP', '192.0.2.1');
            const [{ src }] = await (await route.onRequest(ctx)).json();
            return (await db.getWithMetadata(src.slice('/file/'.length))).metadata;
        }
        const original = await upload();
        assert.equal(original.UploadIP, '192.0.2.1');
        assert.equal('UploadAddress' in original, false);
        const ipQuery = {
            enabled: true, channel: 'customApi',
            customApi: { url: 'https://geo.test/', params: [{ key: 'ip', value: '{ip}' }], responseFields: ['city'] },
        };
        await save({ recordUploadIp: false, ipQuery });
        await save({ ipQuery });
        const untracked = await upload();
        assert.equal('UploadIP' in untracked, false);
        assert.equal('UploadAddress' in untracked, false);
        assert.deepEqual(requests, []);
        await save({ recordUploadIp: true });
        const tracked = await upload();
        assert.equal(tracked.UploadIP, '192.0.2.1');
        assert.equal(tracked.UploadAddress, 'London');
        assert.deepEqual(requests, ['https://geo.test/?ip=192.0.2.1']);
        await Promise.all(waits);
    });

    it('sanitizes destination directories and avoids overwriting duplicate original filenames', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        await db.put('_/photos/photo.png', 'existing', { metadata: { FileName: 'keep.png' } });
        const form = new FormData();
        form.set('file', new File([png()], 'photo.png', { type: 'image/png' }));
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=origin&uploadFolder=..%2Fphotos%2F%2F', form));
        assert.equal(response.status, 200);
        assert.equal(decodeURI((await response.json())[0].src), '/file/_/photos/photo(1).png');
        const record = await db.getWithMetadata('_/photos/photo(1).png');
        assert.equal(record.metadata.Directory, '_/photos/');
        assert.equal(record.metadata.FileName, 'photo.png');
        assert.equal(record.metadata.FileSizeBytes, png().length);
        assert.equal(await db.get('_/photos/photo.png'), 'existing');
        await Promise.all(waits);
    });

    it('accepts filenames with a literal percent sign and still decodes encoded ones', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        for (const [name, id] of [
            ['100%.png', '100_.png'],
            ['%zz.png', '_zz.png'],
            ['%E7%8C%AB 100%.png', '_E7_8C_AB_100_.png'],
            ['%E7%8C%AB.png', '猫.png'],
        ]) {
            const form = new FormData();
            form.set('file', new File([png()], name, { type: 'image/png' }));
            const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=origin', form));
            assert.equal(response.status, 200, name);
            assert.equal(decodeURI((await response.json())[0].src), `/file/${id}`);
            assert.equal((await db.getWithMetadata(id)).metadata.FileName, name);
        }
        await Promise.all(waits);
    });

    it('returns the upload result before the real background tail finishes AI tagging', async () => {
        let release, started = false, finished = false;
        const gate = new Promise(resolve => { release = resolve; });
        const tail = await loadFunction('functions/upload/uploadTools.js', {
            purgeRandomFileListCache: async () => {}, purgePublicFileListCache: async () => {}, purgeCFCache: async () => {},
            analyzeUploadedImage: async () => { started = true; await gate; finished = true; },
        });
        const route = await loadFunction('functions/upload/index.js', { ...mocks, endUpload: tail.endUpload });
        const form = new FormData();
        form.set('file', new File([png()], 'photo.png', { type: 'image/png' }));
        try {
            const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2', form));
            assert.equal(response.status, 200);
            assert.ok((await response.json())[0].src);
            assert.equal(started, true);
            assert.equal(finished, false);
        } finally { release(); await Promise.all(waits); }
        assert.equal(finished, true);
    });

    for (const stage of ['initial', 'review', 'unchanged', 'updated']) {
        it('does not repeat a private HF upload when saving metadata: ' + stage, async () => {
            const { db: adapter, sqlite } = await sqliteDatabase();
            let uploads = 0;
            let inserts = 0;
            let updates = 0;
            const prepare = sqlite.prepare.bind(sqlite);
            sqlite.prepare = sql => {
                if (sql.includes('INSERT INTO files')) {
                    inserts++;
                    if (stage === 'initial') throw new Error('D1_ERROR: database unavailable');
                }
                if (sql.includes('UPDATE files SET label')) {
                    updates++;
                    if (stage === 'review') throw new Error('D1_ERROR: exceeded daily rows written limit');
                }
                return prepare(sql);
            };
            const route = await loadFunction('functions/upload/index.js', {
                ...mocks,
                getDatabase: () => adapter,
                fetchSecurityConfig: async () => ({ upload: { moderate: { enabled: true } } }),
                purgeCDNCache: async () => {},
                moderateContent: async () => stage === 'unchanged' ? 'None' : 'everyone',
                HuggingFaceAPI: class {
                    async uploadFile() { uploads++; return { success: true }; }
                },
            });
            try {
                const form = new FormData();
                form.append('file', new File([png()], 'test.png'));
                const response = await route.onRequest(context('https://test/upload?uploadChannel=huggingface&uploadNameType=origin&autoRetry=true', form));
                const body = await response.json();
                assert.equal(uploads, 1);
                assert.equal(inserts, 1);
                assert.equal(updates, ['initial', 'unchanged'].includes(stage) ? 0 : 1);
                const record = await adapter.getWithMetadata('test.png');
                if (stage === 'initial' || stage === 'review') {
                    assert.equal(response.status, 500);
                    assert.equal(body.operation, stage === 'initial' ? 'DATABASE_WRITE' : 'DATABASE_LABEL');
                    assert.equal(body.code, stage === 'initial' ? 'DATABASE_WRITE' : 'D1_WRITE_LIMIT');
                    assert.equal(body.retryable, false);
                    assert.equal(record?.metadata.Label, stage === 'initial' ? undefined : 'None');
                } else {
                    assert.equal(body[0].src, '/file/test.png');
                    assert.equal(record.metadata.Label, stage === 'updated' ? 'everyone' : 'None');
                    assert.equal(sqlite.db.prepare('SELECT label FROM files').get().label, record.metadata.Label);
                }
            } finally {
                sqlite.db.close();
            }
        });
    }

    for (const outcome of ['rejected', 'written', 'replaced', 'unreadable']) {
        it('only indexes the confirmed KV upload after a moderation write error: ' + outcome, async () => {
            const adapter = getDatabase({ img_url: db });
            const update = adapter.updateUploadLabel.bind(adapter);
            adapter.updateUploadLabel = (id, metadata, label) => update(id, metadata, label, 0);
            const put = db.put;
            let uploads = 0, reviews = 0, completed = 0;
            db.put = async (id, value, options) => {
                if (id !== 'test.png' || options.metadata.Label !== 'everyone') return put(id, value, options);
                reviews++;
                if (outcome === 'written') await put(id, value, options);
                if (outcome === 'replaced') db.records.get(id).metadata.HfFilePath = 'replacement.png';
                if (outcome === 'unreadable') db.getWithMetadata = async () => { throw new Error('KV read failed'); };
                throw new Error('KV rate limit');
            };
            const route = await loadFunction('functions/upload/index.js', {
                ...mocks,
                getDatabase: () => adapter,
                fetchSecurityConfig: async () => ({ upload: { moderate: { enabled: true } } }),
                purgeCDNCache: async () => {},
                moderateContent: async () => 'everyone',
                endUpload: async () => { completed++; },
                HuggingFaceAPI: class {
                    async uploadFile() { uploads++; return { success: true }; }
                },
            });
            const form = new FormData();
            form.append('file', new File([png()], 'test.png'));
            const response = await route.onRequest(context('https://test/upload?uploadChannel=huggingface&uploadNameType=origin&autoRetry=true', form));
            await Promise.all(waits);
            const body = await response.json();
            assert.equal(response.status, 500);
            assert.equal(body.operation, 'DATABASE_LABEL');
            assert.equal(body.code, 'DATABASE_RATE_LIMIT');
            assert.equal(body.retryable, false);
            assert.equal(uploads, 1);
            assert.equal(reviews, 1);
            assert.equal(completed, 0);
            const operations = [...db.records].filter(([key]) => key.startsWith('manage@index@operation_'))
                .map(([, record]) => JSON.parse(record.value));
            if (outcome === 'replaced' || outcome === 'unreadable') {
                assert.equal(operations.length, 0);
            } else {
                assert.equal(operations.length, 1);
                assert.equal(operations[0].type, 'batch_add');
                assert.deepEqual(operations[0].data.files, [{ fileId: 'test.png', metadata: db.records.get('test.png').metadata }]);
            }
        });
    }

    for (const channel of ['cfr2', 's3', 'webdav']) {
        for (const [type, expected] of [['application/octet-stream; charset=binary', 'image/png'], ['application/pdf; name=Test', 'application/pdf; name=test']]) {
            it(`stores consistent metadata and upstream headers for ${channel}: ${type}`, async () => {
                const route = await loadFunction('functions/upload/index.js', mocks);
                const form = new FormData();
                form.append('file', new File([png()], 'photo.PNG', { type }));
                const response = await route.onRequest(context(`https://test/upload?uploadChannel=${channel}&autoRetry=false`, form));
                assert.equal(response.status, 200, await response.clone().text());
                const [{ src }] = await response.json();
                const record = await db.getWithMetadata(src.slice('/file/'.length));
                assert.equal(record.metadata.FileType, expected);
                assert.equal(storage.contentType, expected);
                if (expected === 'image/png') assert.deepEqual([record.metadata.Width, record.metadata.Height], [400, 200]);
                else assert.equal(record.metadata.Width, undefined);
                await Promise.all(waits);
            });
        }
    }

    for (const [format, channel] of [['', 'cfr2'], ['object', 'telegram'], ['unknown', 's3']]) {
        it(`returns ${format || 'default'} upload responses with URL and expiry fields for ${channel}`, async () => {
            const expiresAt = Date.now() + 3600000;
            const route = await loadFunction('functions/upload/index.js', {
                ...mocks,
                fetchPageConfig: async () => ({ config: [{ id: 'urlPrefix', value: 'https://cdn.test/' }] }),
                resolveUploadExpiry: async () => ({ expiresAt }),
            });
            const form = new FormData();
            form.set('file', new File([png()], 'photo.png', { type: 'image/png' }));
            const response = await route.onRequest(context(`https://test/upload?uploadChannel=${channel}&autoRetry=false&returnFormat=full&responseFormat=${format}`, form));
            assert.equal(response.status, 200, await response.clone().text());
            assert.equal(response.headers.get('Content-Type'), 'application/json');
            assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
            const body = await response.json();
            assert.equal(Array.isArray(body), format !== 'object');
            const result = format === 'object' ? body : body[0];
            assert.match(result.src, /^https:\/\/test\/file\/.+/);
            assert.deepEqual(result, {
                src: result.src,
                publicUrl: `https://cdn.test/${result.src.split('/file/')[1]}`,
                expiresAt,
            });
            await Promise.all(waits);
        });
    }

    it('keeps upload error responses unchanged in object mode', async () => {
        const route = await loadFunction('functions/upload/index.js', { ...mocks, userAuthCheck: async () => false });
        const response = await route.onRequest(context('https://test/upload?responseFormat=object'));
        assert.equal(response.status, 401);
        assert.equal(await response.text(), 'Unauthorized');
        assert.deepEqual(storage, {});
    });

    it('enforces format restrictions before ordinary uploads, independent of MIME and response format', async () => {
        mocks.fetchUploadConfig = async () => ({ fileFormat: { enabled: true, mode: 'blacklist', extensions: ['exe'] } });
        const route = await loadFunction('functions/upload/index.js', mocks);
        for (const channel of ['cfr2', 's3', 'telegram', 'discord', 'huggingface', 'webdav', 'external']) {
            const form = new FormData();
            form.set('file', new File([png()], 'blocked.EXE', { type: 'image/png' }));
            const response = await route.onRequest(context(`https://test/upload?uploadChannel=${channel}&responseFormat=object`, form));
            assert.equal(response.status, 400);
            assert.equal((await response.json()).code, 'UPLOAD_FORMAT_NOT_ALLOWED');
            assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
            assert.equal(db.records.size, 0);
            assert.deepEqual(storage, {});
        }
    });

    it('allows matching uploads without filtering the generated name', async () => {
        const originalConfig = await mocks.fetchUploadConfig();
        mocks.fetchUploadConfig = async () => ({ ...originalConfig, fileFormat: { enabled: true, mode: 'whitelist', extensions: ['jpg'] } });
        const route = await loadFunction('functions/upload/index.js', mocks);
        const form = new FormData();
        form.set('file', new File([png()], 'photo.JPG', { type: 'image/png' }));
        const response = await route.onRequest(context('https://test/upload?uploadChannel=cfr2&uploadNameType=short', form));
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal((await response.json()).length, 1);
        await Promise.all(waits);
    });

    it('checks initialization and existing chunk sessions before writing chunks or merging', async () => {
        const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks);
        const merge = await loadFunction('functions/upload/chunkMerge.js', { ...mocks, ...chunk });
        const form = new FormData();
        form.set('originalFileName', 'file.exe');
        form.set('totalChunks', '1');
        const ctx = chunkContext('https://test/upload?uploadChannel=cfr2', form);
        const restricted = { fileFormat: { enabled: true, mode: 'whitelist', extensions: ['png'] } };
        ctx.uploadConfig = restricted;
        assert.equal((await chunk.initializeChunkedUpload(ctx)).status, 400);
        assert.equal(db.records.size, 0);
        ctx.uploadConfig = await mocks.fetchUploadConfig();
        const { uploadId } = await (await chunk.initializeChunkedUpload(ctx)).json();
        const saved = structuredClone([...db.records]);
        ctx.uploadConfig = restricted;
        form.set('uploadId', uploadId);
        form.set('chunkIndex', '0');
        form.set('file', new File([png()], 'part.png', { type: 'image/png' }));
        assert.equal((await (await chunk.handleChunkUpload(ctx)).json()).code, 'UPLOAD_FORMAT_NOT_ALLOWED');
        assert.equal((await (await merge.handleChunkMerge(ctx)).json()).code, 'UPLOAD_FORMAT_NOT_ALLOWED');
        assert.deepEqual([...db.records], saved);
        assert.deepEqual(storage, {});
    });

    it('blocks HuggingFace upload URLs and commits before any upstream writes', async () => {
        mocks.fetchUploadConfig = async () => ({ fileFormat: { enabled: true, mode: 'blacklist', extensions: ['exe'] } });
        mocks.HuggingFaceAPI = class { constructor() { assert.fail('Storage client must not be created'); } };
        const body = { fileName: 'blocked.exe', fullId: 'generated.png', filePath: 'file.png', sha256: 'hash', fileSize: 24, fileSample: 'sample', fileType: 'image/png' };
        for (const endpoint of ['getUploadUrl', 'commitUpload']) {
            const route = await loadFunction(`functions/upload/huggingface/${endpoint}.js`, mocks);
            const response = await route.onRequestPost(context(`https://test/upload/huggingface/${endpoint}`, JSON.stringify(body)));
            assert.equal(response.status, 400);
            assert.equal((await response.json()).code, 'UPLOAD_FORMAT_NOT_ALLOWED');
            assert.equal(db.records.size, 0);
        }
    });

    it('routes Discord API calls and signed attachments through the same proxy without sending the token to attachments', async () => {
        const channel = { name: 'photos', channelId: '42', botToken: 'token', proxyUrl: 'proxy.test' };
        const path = '/attachments/42/2/image.png?ex=123&hm=a%2Bb';
        const requests = [];
        const { DiscordAPI } = await loadFunction('functions/utils/storage/discordAPI.js', {}, {
            async fetch(url, init) {
                const request = new Request(url, init);
                requests.push([request.method, url, request.headers.get('Authorization')]);
                if (request.method === 'DELETE') return new Response(null, { status: 204 });
                if (url.endsWith(path)) return new Response(png());
                return Response.json({ id: '1', attachments: [{ url: 'https://cdn.discordapp.com' + path }] });
            }
        });
        const route = await loadFunction('functions/upload/index.js', {
            ...mocks, DiscordAPI,
            fetchUploadConfig: async () => ({ discord: { channels: [channel] } }),
            moderateContent: async (env, url) => { storage.url = url; return 'None'; }
        });
        const form = new FormData();
        form.append('file', new File([png()], 'image.png', { type: 'image/png' }));
        const response = await route.onRequest(context('https://test/upload?uploadChannel=discord&autoRetry=false', form));
        assert.equal(response.status, 200);
        assert.equal(storage.url, 'https://proxy.test' + path);
        const api = new DiscordAPI(channel.botToken, channel.proxyUrl);
        await api.getFileContent('42', '1');
        assert.equal(await api.deleteMessage('42', '1'), true);
        const messages = 'https://proxy.test/api/v10/channels/42/messages';
        assert.deepEqual(requests, [
            ['POST', messages, 'Bot token'],
            ['GET', messages + '/1', 'Bot token'],
            ['GET', 'https://proxy.test' + path, null],
            ['DELETE', messages + '/1', 'Bot token'],
        ]);
        assert.throws(() => api.attachmentURL('https://unexpected.test/file'), /INVALID_ATTACHMENT_URL/);
    });

    it('retains Telegram special-format routing and serverCompress=false', async () => {
        const route = await loadFunction('functions/upload/index.js', mocks);
        for (const [name, type, query, method] of [
            ['photo.png', 'image/png', '', 'sendPhoto'],
            ['photo.png', 'application/octet-stream', '&serverCompress=false', 'sendDocument'],
            ['photo.svg', 'image/svg+xml; charset=utf-8', '', 'sendDocument'],
            ['photo.ico', 'image/x-icon', '', 'sendDocument'],
            ['photo.GIF', 'image/gif; charset=binary', '', 'sendAnimation'],
            ['photo.WEBP', 'image/webp', '', 'sendAnimation'],
        ]) {
            const form = new FormData();
            form.append('file', new File([png()], name, { type }));
            const response = await route.onRequest(context(`https://test/upload?uploadChannel=telegram&autoRetry=false${query}`, form));
            assert.equal(response.status, 200);
            assert.equal(storage.method, method);
            if (method === 'sendAnimation') assert.equal(storage.fileName.endsWith('.jpeg'), true);
        }
        await Promise.all(waits);
    });

    for (const [channel, fileType, expected, responseFormat] of [
        ['cfr2', 'application/octet-stream; charset=binary', 'image/png', 'array'],
        ['s3', 'application/pdf', 'application/pdf', 'object'],
        ['huggingface', 'image/png', 'image/png', 'array'],
    ]) {
        it(`normalizes ${channel} chunk session, multipart headers and ${responseFormat} merged metadata: ${fileType}`, async () => {
            const expiresAt = Date.now() + 3600000;
            mocks.resolveUploadExpiry = async () => ({ expiresAt });
            mocks.fetchPageConfig = async () => ({ config: [{ id: 'urlPrefix', value: 'https://cdn.test/' }] });
            const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks);
            const form = new FormData();
            form.set('originalFileName', 'photo.png');
            form.set('originalFileType', fileType);
            form.set('totalChunks', '1');
            const uploadContext = chunkContext(`https://test/upload?uploadChannel=${channel}${responseFormat === 'object' ? '&responseFormat=object' : ''}`, form);
            uploadContext.uploadConfig = await mocks.fetchUploadConfig();
            if (channel === 'huggingface') {
                const hf = uploadContext.uploadConfig.huggingface;
                hf.channels.unshift({ name: 'photos', storageType: 'bucket', repo: 'owner/photos' });
                mocks.HuggingFaceAPI.fromChannel = () => ({ async createRepoIfNotExists() {} });
            }
            uploadContext.uploadIp = '192.0.2.1';
            uploadContext.securityConfig.upload.recordUploadIp = true;
            const initialized = await chunk.initializeChunkedUpload(uploadContext);
            assert.equal(initialized.status, 200);
            const initBody = await initialized.json();
            assert.equal(initBody.success, true);
            const { uploadId } = initBody;
            const session = JSON.parse(await db.get(`upload_session_${uploadId}`));
            assert.equal(session.originalFileType, expected);
            if (channel === 'huggingface') {
                assert.equal(session.channelName, 'photos');
                uploadContext.uploadConfig.huggingface.channels.reverse();
                uploadContext.url.searchParams.set('channelName', 'mock');
            }
            assert.equal('uploadIp' in session || 'ipAddress' in session, false);

            const partForm = new FormData();
            for (const [key, value] of form.entries()) partForm.set(key, value);
            partForm.set('uploadId', uploadId);
            partForm.set('chunkIndex', '0');
            partForm.set('file', new File([png()], 'part'));
            uploadContext.formdata = partForm;
            const uploaded = await chunk.handleChunkUpload(uploadContext);
            assert.equal(uploaded.status, 200);
            assert.equal(storage.contentType, expected);
            assert.equal((await db.getWithMetadata(`chunk_${uploadId}_000`)).metadata.status, 'completed');

            const completed = [];
            const merge = await loadFunction('functions/upload/chunkMerge.js', { ...mocks, ...chunk, endUpload: async (ctx, id) => { completed.push({ id, preview: ctx.autoTagPreview }); } });
            const mergeForm = new FormData();
            mergeForm.set('originalFileName', 'photo.png');
            mergeForm.set('uploadId', uploadId);
            mergeForm.set('totalChunks', '1');
            mergeForm.set('autoTagPreview', 'data:image/jpeg;base64,/9j/2Q==');
            // No MIME in merge request: reuse the type stored in the session.
            uploadContext.formdata = mergeForm;
            uploadContext.securityConfig.upload.recordUploadIp = false;
            const merged = await merge.handleChunkMerge(uploadContext);
            assert.equal(merged.status, 200, await merged.clone().text());
            const body = await merged.json();
            assert.equal(Array.isArray(body), responseFormat === 'array');
            const result = responseFormat === 'object' ? body : body[0];
            const { src } = result;
            assert.deepEqual(result, { src, publicUrl: `https://cdn.test/${src.slice('/file/'.length)}`, expiresAt });
            const metadata = (await db.getWithMetadata(src.slice('/file/'.length))).metadata;
            assert.equal(metadata.FileType, expected);
            assert.equal(metadata.FileSizeBytes, 24);
            if (channel === 'huggingface') {
                assert.equal(metadata.Channel, 'HuggingFace');
                assert.equal(metadata.ChannelName, 'photos');
                assert.equal(metadata.S3FileKey, src.slice('/file/'.length));
            }
            assert.equal('UploadIP' in metadata || 'UploadAddress' in metadata, false);
            await Promise.all(waits);
            assert.deepEqual(completed, [{ id: src.slice('/file/'.length), preview: undefined }]);
        });
    }

    it('reuses the multipart upload when KV retries a failed first part and checks a delayed listing', async () => {
        const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks);
        const adapter = mocks.getDatabase();
        const ctx = context('https://test/upload?uploadChannel=cfr2', new FormData());
        ctx.uploadConfig = await mocks.fetchUploadConfig();
        ctx.env.img_r2.createMultipartUpload = () => assert.fail('first part must reuse the upload');
        const metadata = {
            uploadId: 'retry', totalChunks: 2, originalFileName: 'file.zip',
            originalFileType: 'application/zip', uploadChannel: 'cfr2',
        };
        await adapter.put('multipart_retry', JSON.stringify({ uploadId: 'existing', key: 'file.zip' }));
        await adapter.putUploadChunk('chunk_retry_000', new ArrayBuffer(4), { ...metadata, chunkIndex: 0, status: 'failed' });
        const chunks = await chunk.listUploadChunks(adapter, 'retry', 2);
        await adapter.putUploadChunk('chunk_retry_001', '', {
            ...metadata, chunkIndex: 1, status: 'completed', uploadResult: { partNumber: 2, size: 1 },
        });
        await chunk.retryFailedChunks(ctx, adapter, chunks, 'retry', 2);
        assert.equal(chunks.length, 2);
        assert.ok(chunks.every(part => part.status === 'completed'));
        assert.equal(chunks[0].uploadResult.multipartUploadId, 'existing');
        assert.equal(chunks[1].uploadResult.partNumber, 2);
    });

    it('merges 256 Bucket parts in a bounded number of D1 queries and only removes this upload', async () => {
        const { db, sqlite } = await sqliteDatabase();
        try {
            mocks.getDatabase = () => db;
            const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks);
            const merge = await loadFunction('functions/upload/chunkMerge.js', { ...mocks, ...chunk });
            const uploadId = 'upload_example';
            const session = {
                uploadId, totalChunks: 256, originalFileName: 'asset.zip', uploadChannel: 'huggingface',
                channelName: 'bucket', expiresAt: Date.now() + 60000,
            };
            await db.put(`upload_session_${uploadId}`, JSON.stringify(session));
            await db.put(`multipart_${uploadId}`, JSON.stringify({ key: 'asset.zip', uploadId: 'local' }));
            await db.put(`chunk_${uploadId}_other_000`, 'keep');
            for (let i = 0; i < session.totalChunks; i++) {
                await db.putUploadChunk(`chunk_${uploadId}_${String(i).padStart(3, '0')}`, '', {
                    uploadId, chunkIndex: i, status: 'completed',
                    uploadResult: { etag: 'etag', partNumber: i + 1, size: 16 * 1024 * 1024 },
                });
            }
            const form = new FormData();
            form.set('originalFileName', session.originalFileName);
            form.set('uploadId', uploadId);
            form.set('totalChunks', String(session.totalChunks));
            const ctx = chunkContext('https://test/upload?uploadChannel=huggingface', form);
            ctx.uploadConfig = { huggingface: { channels: [{ name: 'bucket', storageType: 'bucket', repo: 'owner/photos' }] } };
            const prepare = sqlite.prepare.bind(sqlite);
            let queries = 0;
            sqlite.prepare = sql => {
                queries++;
                return prepare(sql);
            };
            const response = await merge.handleChunkMerge(ctx);
            assert.equal(response.status, 200, await response.clone().text());
            assert.ok(queries <= 10, `Merge used ${queries} queries`);
            assert.equal((await db.getFile('asset.zip')).metadata.FileSizeBytes, 4 * 1024 ** 3);
            assert.equal(await db.get(`chunk_${uploadId}_other_000`), 'keep');
            assert.equal((await db.list({ prefix: `chunk_${uploadId}_` })).keys.length, 1);
            assert.equal(await db.get(`multipart_${uploadId}`), null);
            assert.equal(await db.get(`upload_session_${uploadId}`), null);
        } finally {
            sqlite.db.close();
        }
    });

    it('accepts absent MIME at chunk initialization and keeps required filename validation', async () => {
        const chunk = await loadFunction('functions/upload/chunkUpload.js', mocks);
        const form = new FormData();
        form.set('originalFileName', 'photo.png');
        form.set('totalChunks', '1');
        const ctx = chunkContext('https://test/upload?uploadChannel=cfr2', form);
        const initialized = await chunk.initializeChunkedUpload(ctx);
        const { uploadId } = await initialized.json();
        assert.equal(JSON.parse(await db.get(`upload_session_${uploadId}`)).originalFileType, 'image/png');
        form.delete('originalFileName');
        assert.equal((await chunk.initializeChunkedUpload(chunkContext('https://test/upload', form))).status, 400);
    });

    it('normalizes HuggingFace direct-upload naming and committed metadata', async () => {
        let namedType;
        let backgroundContext;
        const getUrl = await loadFunction('functions/upload/huggingface/getUploadUrl.js', {
            ...mocks,
            buildUniqueFileId: async (ctx, name, type) => { namedType = type; return name; },
        });
        const body = { fileSize: 24, fileName: 'photo.png', fileType: 'application/octet-stream; charset=binary', sha256: 'mock', fileSample: 'mock' };
        const initialized = await getUrl.onRequestPost(context('https://test/upload/huggingface/getUploadUrl', JSON.stringify(body)));
        assert.equal(initialized.status, 200, await initialized.clone().text());
        assert.equal(namedType, 'image/png');
        const { fullId, filePath } = await initialized.json();
        const commit = await loadFunction('functions/upload/huggingface/commitUpload.js', {
            ...mocks, endUpload: async ctx => { backgroundContext = ctx; },
            fetchSecurityConfig: async () => ({ upload: { recordUploadIp: false } }),
        });
        const ctx = context('https://test/upload/huggingface/commitUpload', JSON.stringify({ ...body, fullId, filePath, autoTagPreview: 'data:image/jpeg;base64,/9j/2Q==' }));
        ctx.request.headers.set('CF-Connecting-IP', '192.0.2.1');
        const response = await commit.onRequestPost(ctx);
        assert.equal(response.status, 200, await response.clone().text());
        const { metadata } = await db.getWithMetadata(fullId);
        assert.equal(metadata.FileType, 'image/png');
        assert.equal('UploadIP' in metadata || 'UploadAddress' in metadata, false);
        await Promise.all(waits);
        assert.equal(backgroundContext.autoTagPreview, undefined);
        assert.ok(backgroundContext.request);
    });
});
