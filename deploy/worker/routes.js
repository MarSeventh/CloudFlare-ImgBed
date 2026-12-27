// 自动生成，请运行 node deploy/worker/generate-routes.js 更新。
// --- 中间件（自动生成） ---
import * as mw_root from '../../functions/_middleware.js';
import * as mw_api from '../../functions/api/_middleware.js';
import * as mw_api_manage from '../../functions/api/manage/_middleware.js';
import * as mw_dav from '../../functions/dav/_middleware.js';
import * as mw_file from '../../functions/file/_middleware.js';
import * as mw_random from '../../functions/random/_middleware.js';
import * as mw_upload from '../../functions/upload/_middleware.js';

// --- 路由模块（自动生成） ---
import * as apiManageBatchIndexChunk from '../../functions/api/manage/batch/index/chunk.js';
import * as apiManageBatchIndexConfig from '../../functions/api/manage/batch/index/config.js';
import * as apiManageBatchIndexFinalize from '../../functions/api/manage/batch/index/finalize.js';
import * as apiManageBatchRestoreChunk from '../../functions/api/manage/batch/restore/chunk.js';
import * as apiManageAiImages from '../../functions/api/manage/ai/images.js';
import * as apiManageAiModels from '../../functions/api/manage/ai/models.js';
import * as apiManageAiTags from '../../functions/api/manage/ai/tags.js';
import * as apiManageAiTest from '../../functions/api/manage/ai/test.js';
import * as apiManageBatchList from '../../functions/api/manage/batch/list.js';
import * as apiManageBatchMove from '../../functions/api/manage/batch/move.js';
import * as apiManageBatchSettings from '../../functions/api/manage/batch/settings.js';
import * as apiManageCusConfigBlockip from '../../functions/api/manage/cusConfig/blockip.js';
import * as apiManageCusConfigBlockipList from '../../functions/api/manage/cusConfig/blockipList.js';
import * as apiManageCusConfigFiles from '../../functions/api/manage/cusConfig/files.js';
import * as apiManageCusConfigList from '../../functions/api/manage/cusConfig/list.js';
import * as apiManageCusConfigWhiteip from '../../functions/api/manage/cusConfig/whiteip.js';
import * as apiManageDedupScan from '../../functions/api/manage/dedup/scan.js';
import * as apiManageDeleteBatch from '../../functions/api/manage/delete/batch.js';
import * as apiManageSysConfigAi from '../../functions/api/manage/sysConfig/ai.js';
import * as apiManageSysConfigHuggingface from '../../functions/api/manage/sysConfig/huggingface.js';
import * as apiManageSysConfigOthers from '../../functions/api/manage/sysConfig/others.js';
import * as apiManageSysConfigPage from '../../functions/api/manage/sysConfig/page.js';
import * as apiManageSysConfigSecurity from '../../functions/api/manage/sysConfig/security.js';
import * as apiManageSysConfigUpload from '../../functions/api/manage/sysConfig/upload.js';
import * as apiManageTagsApply from '../../functions/api/manage/tags/apply.js';
import * as apiManageTagsAutocomplete from '../../functions/api/manage/tags/autocomplete.js';
import * as apiManageTagsBatch from '../../functions/api/manage/tags/batch.js';
import * as apiAuthAdminLogin from '../../functions/api/auth/adminLogin.js';
import * as apiAuthLogin from '../../functions/api/auth/login.js';
import * as apiAuthLogout from '../../functions/api/auth/logout.js';
import * as apiAuthResetAuth from '../../functions/api/auth/resetAuth.js';
import * as apiAuthSessionCheck from '../../functions/api/auth/sessionCheck.js';
import * as apiBingWallpaper_index from '../../functions/api/bing/wallpaper/index.js';
import * as apiManageApiTokens from '../../functions/api/manage/apiTokens.js';
import * as apiManageExpiry from '../../functions/api/manage/expiry.js';
import * as apiManageList from '../../functions/api/manage/list.js';
import * as apiManageQuota from '../../functions/api/manage/quota.js';
import * as apiPublicList from '../../functions/api/public/list.js';
import * as uploadHuggingfaceCommitUpload from '../../functions/upload/huggingface/commitUpload.js';
import * as uploadHuggingfaceCompleteMultipart from '../../functions/upload/huggingface/completeMultipart.js';
import * as uploadHuggingfaceGetUploadUrl from '../../functions/upload/huggingface/getUploadUrl.js';
import * as apiChannels from '../../functions/api/channels.js';
import * as apiDirectoryTree from '../../functions/api/directoryTree.js';
import * as apiFetchRes from '../../functions/api/fetchRes.js';
import * as apiUserConfig from '../../functions/api/userConfig.js';
import * as random_index from '../../functions/random/index.js';
import * as upload_index from '../../functions/upload/index.js';
import * as apiManageBlockCatchAll from '../../functions/api/manage/block/[[path]].js';
import * as apiManageDeleteCatchAll from '../../functions/api/manage/delete/[[path]].js';
import * as apiManageMetadataCatchAll from '../../functions/api/manage/metadata/[[path]].js';
import * as apiManageMoveCatchAll from '../../functions/api/manage/move/[[path]].js';
import * as apiManageRenameCatchAll from '../../functions/api/manage/rename/[[path]].js';
import * as apiManageTagsCatchAll from '../../functions/api/manage/tags/[[path]].js';
import * as apiManageWhiteCatchAll from '../../functions/api/manage/white/[[path]].js';
import * as davCatchAll from '../../functions/dav/[[path]].js';
import * as fileCatchAll from '../../functions/file/[[path]].js';

export const routes = [
    { path: '/api/manage/batch/index/chunk', module: apiManageBatchIndexChunk, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/batch/index/config', module: apiManageBatchIndexConfig, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/batch/index/finalize', module: apiManageBatchIndexFinalize, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/batch/restore/chunk', module: apiManageBatchRestoreChunk, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/ai/images', module: apiManageAiImages, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/ai/models', module: apiManageAiModels, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/ai/tags', module: apiManageAiTags, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/ai/test', module: apiManageAiTest, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/batch/list', module: apiManageBatchList, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/batch/move', module: apiManageBatchMove, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/batch/settings', module: apiManageBatchSettings, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/cusConfig/blockip', module: apiManageCusConfigBlockip, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/cusConfig/blockipList', module: apiManageCusConfigBlockipList, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/cusConfig/files', module: apiManageCusConfigFiles, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/cusConfig/list', module: apiManageCusConfigList, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/cusConfig/whiteip', module: apiManageCusConfigWhiteip, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/dedup/scan', module: apiManageDedupScan, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/delete/batch', module: apiManageDeleteBatch, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/sysConfig/ai', module: apiManageSysConfigAi, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/sysConfig/huggingface', module: apiManageSysConfigHuggingface, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/sysConfig/others', module: apiManageSysConfigOthers, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/sysConfig/page', module: apiManageSysConfigPage, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/sysConfig/security', module: apiManageSysConfigSecurity, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/sysConfig/upload', module: apiManageSysConfigUpload, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/tags/apply', module: apiManageTagsApply, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/tags/autocomplete', module: apiManageTagsAutocomplete, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/tags/batch', module: apiManageTagsBatch, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/auth/adminLogin', module: apiAuthAdminLogin, middlewares: [mw_root, mw_api] },
    { path: '/api/auth/login', module: apiAuthLogin, middlewares: [mw_root, mw_api] },
    { path: '/api/auth/logout', module: apiAuthLogout, middlewares: [mw_root, mw_api] },
    { path: '/api/auth/resetAuth', module: apiAuthResetAuth, middlewares: [mw_root, mw_api] },
    { path: '/api/auth/sessionCheck', module: apiAuthSessionCheck, middlewares: [mw_root, mw_api] },
    { path: '/api/bing/wallpaper', module: apiBingWallpaper_index, middlewares: [mw_root, mw_api] },
    { path: '/api/manage/apiTokens', module: apiManageApiTokens, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/expiry', module: apiManageExpiry, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/list', module: apiManageList, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/manage/quota', module: apiManageQuota, middlewares: [mw_root, mw_api, mw_api_manage] },
    { path: '/api/public/list', module: apiPublicList, middlewares: [mw_root, mw_api] },
    { path: '/upload/huggingface/commitUpload', module: uploadHuggingfaceCommitUpload, middlewares: [mw_root, mw_upload] },
    { path: '/upload/huggingface/completeMultipart', module: uploadHuggingfaceCompleteMultipart, middlewares: [mw_root, mw_upload] },
    { path: '/upload/huggingface/getUploadUrl', module: uploadHuggingfaceGetUploadUrl, middlewares: [mw_root, mw_upload] },
    { path: '/api/channels', module: apiChannels, middlewares: [mw_root, mw_api] },
    { path: '/api/directoryTree', module: apiDirectoryTree, middlewares: [mw_root, mw_api] },
    { path: '/api/fetchRes', module: apiFetchRes, middlewares: [mw_root, mw_api] },
    { path: '/api/userConfig', module: apiUserConfig, middlewares: [mw_root, mw_api] },
    { path: '/random', module: random_index, middlewares: [mw_root, mw_random] },
    { path: '/upload', module: upload_index, middlewares: [mw_root, mw_upload] },
    { path: '/api/manage/block/', module: apiManageBlockCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/api/manage/delete/', module: apiManageDeleteCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/api/manage/metadata/', module: apiManageMetadataCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/api/manage/move/', module: apiManageMoveCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/api/manage/rename/', module: apiManageRenameCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/api/manage/tags/', module: apiManageTagsCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/api/manage/white/', module: apiManageWhiteCatchAll, middlewares: [mw_root, mw_api, mw_api_manage], catchAll: true },
    { path: '/dav/', module: davCatchAll, middlewares: [mw_root, mw_dav], catchAll: true },
    { path: '/file/', module: fileCatchAll, middlewares: [mw_root, mw_file], catchAll: true },
];
