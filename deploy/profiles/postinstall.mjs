// Docker 安装依赖时还没有前端文件，Workers 由部署工作流生成清单。
if (process.env.CF_PAGES === '1') {
    const { createBuildInfo, writeBuildManifest } = await import('../../.github/workflows/scripts/build-info.mjs');
    const build = await createBuildInfo({ env: process.env });
    await writeBuildManifest('frontend-dist/.sanyue-build.json', build);
}
