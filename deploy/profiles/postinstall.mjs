// Docker 安装依赖时还没有前端文件，Workers 由部署工作流生成清单。
if (process.env.CF_PAGES === '1') {
    const { createBuildInfo, writeBuildManifest } = await import('../../.github/workflows/scripts/build-info.mjs');
    // Pages 托管构建仍用 Wrangler 3，不支持导入 .sql。只给 Pages 预打包数据库入口。
    const { build: bundle } = await import('esbuild');
    await bundle({
        entryPoints: ['database/runtimeSchema/index.js'],
        outfile: 'database/runtimeSchema.js',
        bundle: true,
        format: 'esm',
        // 保留与 migrate.js 共用的结构版本缓存，避免预打包生成第二份 WeakMap。
        external: ['./database/versions.js'],
        loader: { '.sql': 'text' },
    });
    const build = await createBuildInfo({ env: process.env });
    await writeBuildManifest('frontend-dist/.sanyue-build.json', build);
}
