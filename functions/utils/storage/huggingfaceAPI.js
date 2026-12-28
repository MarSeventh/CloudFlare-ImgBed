import { APIError } from '../apiResponse.js';
import { deleteFailed, storageFailure, takeExtraRequest } from './deletion.js';

// Bucket 的管理操作和 Dataset 共用 Hub API，文件内容分别经 S3 和 LFS 传输。
export class HuggingFaceAPI {
    static fromChannel({ token, repo, isPrivate, storageType }) {
        return new HuggingFaceAPI(token, repo, isPrivate, storageType);
    }

    constructor(token, repo, isPrivate = false, storageType = 'dataset') {
        this.isBucket = storageType === 'bucket';
        this.resource = this.isBucket ? 'buckets' : 'datasets';
        this.token = token;
        this.repo = repo;  // 格式: username/repo-name
        this.isPrivate = isPrivate;
        this.baseURL = 'https://huggingface.co';
    }

    /**
     * 计算文件的 SHA256 哈希（仅在未提供预计算哈希时使用）
     * @param {Blob} blob 
     * @returns {Promise<string>} hex string
     */
    async sha256(blob) {
        const buffer = await blob.arrayBuffer();
        const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    async repositoryRequest(path, method = 'GET', body) {
        if (!/^[\w-]+\/\w(?:[\w.-]*\w)?$/.test(this.repo)) {
            throw new APIError('HF_REPO', 'Expected a Hugging Face repository ID in owner/name format.');
        }
        let response;
        try {
            response = await fetch(this.baseURL + '/api/' + path, {
                method,
                headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                redirect: 'manual',
                signal: AbortSignal.timeout(30000),
            });
            if (response.ok) return await response.json();
        } catch {
            throw new APIError('HF_REQUEST', 'Could not read the Hugging Face response.', 502);
        }

        const code = response.headers.get('X-Error-Code');
        await response.body?.cancel();
        // Hub 也可能对尚未创建的仓库返回 401 RepoNotFound。
        if (method === 'GET' && (response.status === 404 || (response.status === 401 && code === 'RepoNotFound'))) {
            return null;
        }
        if (response.status === 401 || response.status === 403) {
            throw new APIError('HF_ACCESS', 'Check the Hugging Face token and repository permissions.');
        }
        throw new APIError('HF_REQUEST', 'Hugging Face could not complete the request.', 502, { status: response.status });
    }

    async getRepoInfo(includeStorage = false) {
        const fields = includeStorage ? 'private&expand=usedStorage&expand=mainSize' : 'private';
        const path = this.isBucket ? `buckets/${this.repo}` : `datasets/${this.repo}?expand=${fields}`;
        const data = await this.repositoryRequest(path);
        if (!data) return null;
        if (typeof data.private !== 'boolean') throw new APIError('HF_REQUEST', 'Missing repository visibility.', 502);
        if (this.isBucket) return { isPrivate: data.private, usedStorage: data.size };
        return { isPrivate: data.private, usedStorage: data.usedStorage, mainSize: data.mainSize };
    }

    async setVisibility(isPrivate) {
        const data = await this.repositoryRequest(`${this.resource}/${this.repo}/settings`, 'PUT', { private: isPrivate });
        const updated = data.private ?? (await this.getRepoInfo())?.isPrivate;
        if (updated !== isPrivate) throw new APIError('HF_REQUEST', 'Repository visibility was not confirmed.', 502);
    }

    async squashHistory() {
        const result = await this.repositoryRequest(`datasets/${this.repo}/super-squash/main`, 'POST', {
            message: 'Squash dataset history',
        });
        if (!result.commitId) throw new APIError('HF_REQUEST', 'History cleanup was not confirmed.', 502);
    }

    async createRepoIfNotExists() {
        let info = await this.getRepoInfo();
        if (!info) {
            try {
                if (this.isBucket) {
                    await this.repositoryRequest(`buckets/${this.repo}`, 'POST', {
                        visibility: this.isPrivate ? 'private' : 'public'
                    });
                } else {
                    const [organization, name] = this.repo.split('/');
                    await this.repositoryRequest('repos/create', 'POST', {
                        organization, name, type: 'dataset', private: this.isPrivate
                    });
                }
                return;
            } catch (error) {
                // 并发首次上传时，另一个请求可能已经建好仓库。
                if (error.details?.status !== 409) throw error;
                info = await this.getRepoInfo();
                if (!info) throw error;
            }
        }
        if (this.isPrivate && !info.isPrivate) {
            throw new Error('Hugging Face repository is public. Check channel visibility before uploading.');
        }
    }

    /**
     * 步骤1: Preupload - 检查文件是否需要 LFS
     */
    async preupload(filePath, fileSize, fileSample) {
        const url = `${this.baseURL}/api/datasets/${this.repo}/preupload/main`;
        
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                files: [{
                    path: filePath,
                    size: fileSize,
                    sample: fileSample
                }]
            })
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Preupload failed: ${response.status} - ${error}`);
        }

        return await response.json();
    }

    /**
     * 步骤2: LFS Batch - 获取上传 URL
     */
    async lfsBatch(oid, fileSize) {
        const url = `${this.baseURL}/datasets/${this.repo}.git/info/lfs/objects/batch`;
        
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.token}`,
                'Accept': 'application/vnd.git-lfs+json',
                'Content-Type': 'application/vnd.git-lfs+json'
            },
            body: JSON.stringify({
                operation: 'upload',
                transfers: ['basic', 'multipart'],
                hash_algo: 'sha_256',
                ref: { name: 'main' },
                objects: [{ oid, size: fileSize }]
            })
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`LFS batch failed: ${response.status} - ${error}`);
        }

        return await response.json();
    }

    /**
     * 步骤3: 上传文件到 LFS 存储
     * @param {object} uploadAction - 上传动作信息
     * @param {File|Blob} file - 文件
     * @param {string} oid - 文件的 SHA256 哈希
     */
    async uploadToLFS(uploadAction, file, oid) {
        const { href, header } = uploadAction;

        // 检查是否是分片上传
        if (header?.chunk_size) {
            return await this.uploadMultipart(uploadAction, file, oid);
        }

        // 基本上传
        const response = await fetch(href, {
            method: 'PUT',
            headers: header || {},
            body: file
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`LFS upload failed: ${response.status} - ${error}`);
        }

        return true;
    }

    /**
     * 分片上传（大文件）
     * @param {object} uploadAction - 上传动作信息
     * @param {File|Blob} file - 文件
     * @param {string} oid - 文件的 SHA256 哈希
     */
    async uploadMultipart(uploadAction, file, oid) {
        const { href: completionUrl, header } = uploadAction;
        const chunkSize = parseInt(header.chunk_size);
        
        // 获取所有分片的上传 URL
        const parts = Object.keys(header).filter(key => /^[0-9]+$/.test(key));
        console.log(`Multipart upload: ${parts.length} parts, chunk size: ${chunkSize}`);

        const completeParts = [];

        for (const part of parts) {
            const index = parseInt(part) - 1;
            const start = index * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            const chunk = file.slice(start, end);
            
            console.log(`Uploading part ${part}/${parts.length}`);
            const response = await fetch(header[part], {
                method: 'PUT',
                body: chunk
            });

            if (!response.ok) {
                throw new Error(`Failed to upload part ${part}: ${response.status}`);
            }

            const etag = response.headers.get('ETag');
            if (!etag) {
                throw new Error(`No ETag for part ${part}`);
            }

            completeParts.push({ partNumber: parseInt(part), etag });
        }

        // 完成分片上传
        console.log('Completing multipart upload...');
        const completeResponse = await fetch(completionUrl, {
            method: 'POST',
            headers: {
                'Accept': 'application/vnd.git-lfs+json',
                'Content-Type': 'application/vnd.git-lfs+json'
            },
            body: JSON.stringify({
                oid: oid,
                parts: completeParts
            })
        });

        if (!completeResponse.ok) {
            const error = await completeResponse.text();
            throw new Error(`Multipart complete failed: ${completeResponse.status} - ${error}`);
        }

        return true;
    }

    /**
     * 步骤4: 提交 LFS 文件引用
     */
    async commitLfsFile(filePath, oid, fileSize, commitMessage) {
        const url = `${this.baseURL}/api/datasets/${this.repo}/commit/main`;
        
        // NDJSON 格式
        const body = [
            JSON.stringify({
                key: 'header',
                value: { summary: commitMessage }
            }),
            JSON.stringify({
                key: 'lfsFile',
                value: {
                    path: filePath,
                    algo: 'sha256',
                    size: fileSize,
                    oid: oid
                }
            })
        ].join('\n');

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.token}`,
                'Content-Type': 'application/x-ndjson'
            },
            body
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Commit failed: ${response.status} - ${error}`);
        }

        return await response.json();
    }

    /**
     * 获取 LFS 上传信息（用于前端直传大文件）
     * 返回上传 URL 和必要的信息，让前端直接上传到 S3
     * @param {number} fileSize - 文件大小
     * @param {string} filePath - 存储路径
     * @param {string} sha256 - 文件的 SHA256 哈希
     * @param {string} fileSample - 文件前512字节的 base64
     */
    async getLfsUploadInfo(fileSize, filePath, sha256, fileSample) {
        // 确保仓库存在
        await this.createRepoIfNotExists();

        // 1. Preupload 检查
        console.log('Preupload check for direct upload...');
        const preuploadResult = await this.preupload(filePath, fileSize, fileSample);

        const fileInfo = preuploadResult.files?.[0];
        const needsLfs = fileInfo?.uploadMode === 'lfs';

        if (!needsLfs) {
            // 小文件不需要 LFS，返回 null 让后端处理
            return { needsLfs: false };
        }

        // 2. LFS Batch - 获取上传 URL
        console.log('LFS batch request for direct upload...');
        const batchResult = await this.lfsBatch(sha256, fileSize);

        const obj = batchResult.objects?.[0];
        if (obj?.error) {
            throw new Error(`LFS error: ${obj.error.message}`);
        }

        // 检查文件是否已存在
        if (!obj?.actions?.upload) {
            return {
                needsLfs: true,
                alreadyExists: true,
                oid: sha256,
                filePath
            };
        }

        // 返回上传信息
        return {
            needsLfs: true,
            alreadyExists: false,
            oid: sha256,
            filePath,
            uploadAction: obj.actions.upload
        };
    }

    /**
     * 上传文件（完整流程）- 用于小文件或后端代理上传
     * @param {File|Blob} file - 要上传的文件
     * @param {string} filePath - 存储路径
     * @param {string} commitMessage - 提交信息
     * @param {string} precomputedSha256 - 前端预计算的 SHA256（可选，传入可避免后端计算）
     */
    async uploadFile(file, filePath, commitMessage = 'Upload file', precomputedSha256 = null) {
        try {
            // 确保仓库存在
            await this.createRepoIfNotExists();

            console.log('=== HuggingFace LFS Upload ===');
            console.log('Repo:', this.repo);
            console.log('Path:', filePath);
            console.log('Size:', file.size);

            // 1. 使用预计算的 SHA256 或在后端计算
            let oid;
            if (precomputedSha256) {
                console.log('Using precomputed SHA256:', precomputedSha256);
                oid = precomputedSha256;
            } else {
                console.log('Computing SHA256 on server (may timeout for large files)...');
                oid = await this.sha256(file);
                console.log('SHA256:', oid);
            }

            // 2. 获取文件样本（前512字节的base64）
            const sampleBytes = new Uint8Array(await file.slice(0, 512).arrayBuffer());
            const sample = btoa(String.fromCharCode(...sampleBytes));

            // 3. Preupload 检查
            console.log('Preupload check...');
            const preuploadResult = await this.preupload(filePath, file.size, sample);

            const fileInfo = preuploadResult.files?.[0];
            const needsLfs = fileInfo?.uploadMode === 'lfs';
            console.log('Needs LFS:', needsLfs);

            if (needsLfs) {
                // 4. LFS Batch - 获取上传 URL
                console.log('LFS batch request...');
                const batchResult = await this.lfsBatch(oid, file.size);

                const obj = batchResult.objects?.[0];
                if (obj?.error) {
                    throw new Error(`LFS error: ${obj.error.message}`);
                }

                // 5. 上传到 LFS 存储（如果需要）
                if (obj?.actions?.upload) {
                    console.log('Uploading to LFS storage...');
                    await this.uploadToLFS(obj.actions.upload, file, oid);
                    console.log('LFS upload complete');
                } else {
                    console.log('File already exists in LFS');
                }

                // 6. 提交 LFS 文件引用
                console.log('Committing LFS file...');
                const commitResult = await this.commitLfsFile(filePath, oid, file.size, commitMessage);
                console.log('Commit result:', JSON.stringify(commitResult));
            } else {
                // 非 LFS 文件：直接 base64 提交（小文本文件）
                console.log('Direct commit (non-LFS)...');
                await this.commitDirectFile(filePath, file, commitMessage);
            }

            const fileUrl = `${this.baseURL}/datasets/${this.repo}/resolve/main/${filePath}`;
            return {
                success: true,
                filePath,
                fileUrl,
                fileSize: file.size,
                oid
            };

        } catch (error) {
            console.error('HuggingFace upload error:', error.message);
            throw error;
        }
    }

    /**
     * 直接提交文件（非 LFS，用于小文本文件）
     */
    async commitDirectFile(filePath, file, commitMessage) {
        const url = `${this.baseURL}/api/datasets/${this.repo}/commit/main`;
        
        const bytes = new Uint8Array(await file.arrayBuffer());
        // 分块转换，避免大文件导致 Maximum call stack size exceeded
        const chunkSize = 4096;
        const parts = [];
        for (let i = 0; i < bytes.length; i += chunkSize) {
            const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
            let s = '';
            for (let j = 0; j < chunk.length; j++) {
                s += String.fromCharCode(chunk[j]);
            }
            parts.push(s);
        }
        const content = btoa(parts.join(''));
        
        const body = [
            JSON.stringify({
                key: 'header',
                value: { summary: commitMessage }
            }),
            JSON.stringify({
                key: 'file',
                value: {
                    path: filePath,
                    content: content,
                    encoding: 'base64'
                }
            })
        ].join('\n');

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.token}`,
                'Content-Type': 'application/x-ndjson'
            },
            body
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Direct commit failed: ${response.status} - ${error}`);
        }

        return await response.json();
    }

    /**
     * 删除文件
     */
    async deleteFile(filePath, commitMessage = 'Delete file', options = {}) {
        const url = `${this.baseURL}/api/datasets/${this.repo}/commit/main`;

        const body = [
            JSON.stringify({
                key: 'header',
                value: { summary: commitMessage }
            }),
            JSON.stringify({
                key: 'deletedFile',
                value: { path: filePath }
            })
        ].join('\n');

        for (let attempt = 0; ; attempt++) {
            if (attempt > 0 && !takeExtraRequest(options)) return false;
            let response;
            try {
                response = await fetch(url, {
                    method: 'POST',
                    redirect: 'manual',
                    headers: {
                        'Authorization': `Bearer ${this.token}`,
                        'Content-Type': 'application/x-ndjson'
                    },
                    body
                });
            } catch (error) {
                if (!(error instanceof TypeError) || attempt === 3) throw error;
                await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
                continue;
            }

            const status = response.status;
            const errorCode = response.headers.get('X-Error-Code');
            await response.body?.cancel();
            if (status === 404 && errorCode === 'EntryNotFound') return true;
            if (response.ok && status !== 202 && !/text\/html/i.test(response.headers.get('Content-Type'))) return true;
            if (errorCode === 'RepoNotFound' || errorCode === 'RevisionNotFound') return deleteFailed(options, 'STORAGE_CONFIG');

            // commit 拒绝删除时不一定给出 EntryNotFound。只有同一仓库和分支明确返回空列表，才能清理残留记录。
            if ([400, 404, 422].includes(status)) {
                if (!takeExtraRequest(options)) return false;
                try {
                    const entries = await this.repositoryRequest(`datasets/${this.repo}/paths-info/main`, 'POST', {
                        paths: [filePath],
                    });
                    if (!Array.isArray(entries)) return deleteFailed(options, 'STORAGE_UNCONFIRMED');
                    return !entries.length || deleteFailed(options, 'STORAGE');
                } catch (error) {
                    return deleteFailed(options, error.code === 'HF_ACCESS' ? 'STORAGE_ACCESS' : storageFailure(error.details?.status));
                }
            }
            const retryAfter = response.headers.get('Retry-After');
            const reset = response.headers.get('RateLimit')?.match(/\bt=(\d+)/)?.[1];
            if (attempt === 3 || (status !== 409 && status !== 429 && status < 500)) {
                return deleteFailed(options, storageFailure(status));
            }
            const wait = retryAfter === null ? Number(reset) * 1000
                : /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000
                    : Date.parse(retryAfter) - Date.now();
            if (wait > 30000) return deleteFailed(options, storageFailure(status));
            const delay = Number.isFinite(wait) ? Math.max(1000, wait) : 1000 * 2 ** attempt;
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    /**
     * 获取文件内容（用于私有仓库代理）
     */
    async getFileContent(filePath, { signal } = {}) {
        const fileUrl = `${this.baseURL}/datasets/${this.repo}/resolve/main/${filePath.split('/').map(encodeURIComponent).join('/')}`;
        return await fetch(fileUrl, {
            headers: this.isPrivate ? { 'Authorization': `Bearer ${this.token}` } : {},
            signal
        });
    }

    /**
     * 获取文件 URL
     */
    getFileURL(filePath) {
        return `${this.baseURL}/datasets/${this.repo}/resolve/main/${filePath}`;
    }

    static getMetadataFileSize(metadata = {}) {
        const fileSizeBytes = Number(metadata?.FileSizeBytes);
        if (Number.isFinite(fileSizeBytes) && fileSizeBytes > 0) {
            return Math.floor(fileSizeBytes);
        }

        const fileSizeMB = Number(metadata?.FileSize);
        if (Number.isFinite(fileSizeMB) && fileSizeMB > 0) {
            return Math.floor(fileSizeMB * 1024 * 1024);
        }

        return null;
    }
}
