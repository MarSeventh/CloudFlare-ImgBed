const listPermissions = new Map([
    ['', 'list'],
    ['info', 'list'],
    ['database-status', 'list'],
    ['database-retry', 'manage'],
    ['index-storage-stats', 'list'],
    ['merge-operations', 'list'],
    ['rebuild', 'manage'],
    ['delete-operations', 'manage'],
]);

export function getListOperation(url) {
    const action = url.searchParams.get('action') || '';
    const permission = listPermissions.get(action);
    return permission ? { action, permission } : null;
}

// 管理端默认需要 manage，只有明确开放给其他权限的操作可以例外。
export function getManagePermission(url) {
    const path = url.pathname.toLowerCase().replace(/\/$/, '');
    if (path === '/api/manage/list') {
        return getListOperation(url)?.permission ?? 'manage';
    }
    if (path === '/api/manage/batch/list') {
        return 'list';
    }
    if (path === '/api/manage/delete' || path.startsWith('/api/manage/delete/')) {
        return 'delete';
    }
    return 'manage';
}
