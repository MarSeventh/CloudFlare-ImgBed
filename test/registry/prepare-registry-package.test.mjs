import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareRegistryPackage } from '../../.github/workflows/scripts/prepare-registry-package.mjs';
import { createBuildInfo } from '../../.github/workflows/scripts/build-info.mjs';
import { validateBuildManifest, createPackageVersion } from '../../.github/workflows/scripts/build-manifest.mjs';

const commit = '0123456789abcdef0123456789abcdef01234567';

async function initializeFixture(context) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'imgbed-registry-package-'));
  context.after(() => rm(fixtureRoot, { force: true, recursive: true }));
  const repositoryPath = join(fixtureRoot, 'repository');
  const stagingPath = join(fixtureRoot, 'staging');
  const manifestPath = join(fixtureRoot, 'build-manifest.json');
  await mkdir(join(repositoryPath, 'frontend-dist', 'js'), { recursive: true });
  const packageJson = {
    name: 'cloudflare-imgbed', version: '2.7.8', private: true,
    scripts: { prepublishOnly: 'do-not-run' }, workspaces: ['deploy/*'],
    dependencies: { unwanted: '1.0.0' }, publishConfig: { registry: 'https://example.invalid', access: 'restricted' },
  };
  await writeFile(join(repositoryPath, 'package.json'), JSON.stringify(packageJson));
  await writeFile(join(repositoryPath, 'LICENSE'), 'MIT License\n');
  await writeFile(join(repositoryPath, 'README.md'), 'backend deployment documentation');
  for (const file of ['Dockerfile', 'package-lock.json', '.npmrc', 'untracked.txt']) {
    await writeFile(join(repositoryPath, file), 'must not be shipped');
  }
  for (const directory of ['functions', 'deploy', 'test', '.github', 'node_modules', 'data']) {
    await mkdir(join(repositoryPath, directory));
    await writeFile(join(repositoryPath, directory, 'excluded.js'), 'must not be shipped');
  }
  await writeFile(join(repositoryPath, 'frontend-dist', 'index.html'), '<html></html>');
  await writeFile(join(repositoryPath, 'frontend-dist', 'js', 'app.js'), 'app\n');
  await writeFile(join(repositoryPath, 'frontend-dist', '.sanyue-build.json'), '{"stale":true}');
  const manifest = await createBuildInfo({ root: repositoryPath, commit, dirty: false, env: {} });
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { fixtureRoot, root: repositoryPath, stagingPath, manifestPath, manifest };
}

test('stages only frontend assets, generated metadata, README and LICENSE', async context => {
  const fixture = await initializeFixture(context);
  const result = await prepareRegistryPackage(fixture);
  assert.ok(result.copiedFileCount > 0);
  assert.deepEqual((await readdir(fixture.stagingPath)).sort(), ['LICENSE', 'README.md', 'frontend-dist', 'package.json']);
  assert.equal(await readFile(join(fixture.stagingPath, 'frontend-dist', 'js', 'app.js'), 'utf8'), 'app\n');
  const staged = JSON.parse(await readFile(join(fixture.stagingPath, 'package.json'), 'utf8'));
  assert.equal(staged.name, fixture.manifest.packageName);
  assert.equal(staged.version, fixture.manifest.packageVersion);
  assert.equal(staged.private, undefined);
  assert.equal(staged.scripts, undefined);
  assert.equal(staged.workspaces, undefined);
  assert.equal(staged.dependencies, undefined);
  assert.deepEqual(staged.files, ['frontend-dist/', 'LICENSE', 'README.md']);
  assert.deepEqual(staged.publishConfig, { registry: 'https://registry.npmjs.org/', access: 'public' });
  assert.equal(staged.repository.url, 'https://github.com/MarSeventh/CloudFlare-ImgBed');
  assert.deepEqual(staged.sanyueBuild, fixture.manifest);
  const manifest = JSON.parse(await readFile(join(fixture.stagingPath, 'frontend-dist', '.sanyue-build.json'), 'utf8'));
  assert.deepEqual(manifest, fixture.manifest);
  assert.match(await readFile(join(fixture.stagingPath, 'README.md'), 'utf8'), /frontend builds only/);
});

test('uses one strict manifest schema and version generator', async context => {
  const { manifest } = await initializeFixture(context);
  assert.throws(() => validateBuildManifest({ ...manifest, commit: commit.toUpperCase() }), /40 lowercase hexadecimal/);
  assert.throws(() => validateBuildManifest({ ...manifest, buildId: 'f'.repeat(20) }), /first 20 commit characters/);
  assert.throws(() => validateBuildManifest({ ...manifest, unexpected: true }), /must contain exactly/);
  for (const version of ['02.7.8', '2.07.8', '2.7.08', '2.7.8-beta.1', '9007199254740992.0.0']) {
    assert.throws(() => createPackageVersion(version, commit), /stable x\.y\.z/);
    assert.throws(() => validateBuildManifest({ ...manifest, version }), /stable x\.y\.z/);
  }
  assert.equal(createPackageVersion('0.0.0', '0'.repeat(40)), `0.0.0-commit.g${'0'.repeat(20)}`);
});

test('rejects staging inside or above the repository without changing files', async context => {
  const fixture = await initializeFixture(context);
  await assert.rejects(prepareRegistryPackage({ ...fixture, stagingPath: join(fixture.root, 'frontend-dist') }), /outside the repository/);
  await assert.rejects(prepareRegistryPackage({ ...fixture, stagingPath: fixture.fixtureRoot }), /parent directories/);
  assert.equal(await readFile(join(fixture.root, 'frontend-dist', 'js', 'app.js'), 'utf8'), 'app\n');
});

test('rejects an existing staging directory without deleting its contents', async context => {
  const fixture = await initializeFixture(context);
  await mkdir(fixture.stagingPath);
  const sentinelPath = join(fixture.stagingPath, 'keep.txt');
  await writeFile(sentinelPath, 'keep user data');
  await assert.rejects(prepareRegistryPackage(fixture), { code: 'EEXIST' });
  assert.equal(await readFile(sentinelPath, 'utf8'), 'keep user data');
});

test('rejects dirty builds and frontend content changed since manifest generation', async context => {
  const fixture = await initializeFixture(context);
  await writeFile(fixture.manifestPath, JSON.stringify({ ...fixture.manifest, dirty: true }));
  await assert.rejects(prepareRegistryPackage(fixture), /dirty build/);
  await writeFile(fixture.manifestPath, JSON.stringify(fixture.manifest));
  await writeFile(join(fixture.root, 'frontend-dist', 'js', 'app.js'), 'modified');
  await assert.rejects(prepareRegistryPackage(fixture), /digest/);
});

test('rejects asset directory symlinks instead of copying files outside the whitelist', async context => {
  const fixture = await initializeFixture(context);
  await symlink(join(fixture.root, 'functions'), join(fixture.root, 'frontend-dist', 'external'), 'junction');
  await assert.rejects(prepareRegistryPackage(fixture), /Unsupported entry|symlink/);
});
