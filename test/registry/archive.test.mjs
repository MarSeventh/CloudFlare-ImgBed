import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createBuildInfo } from '../../.github/workflows/scripts/build-info.mjs';
import { prepareRegistryPackage } from '../../.github/workflows/scripts/prepare-registry-package.mjs';
import { verifyRegistryArchive } from '../../.github/workflows/scripts/verify-registry-archive.mjs';

const execFileAsync = promisify(execFile);
async function fixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'imgbed-archive-test-'));
  context.after(() => rm(directory, { force: true, recursive: true }));
  const root = join(directory, 'source');
  const stagingPath = join(directory, 'package');
  const manifestPath = join(directory, 'manifest.json');
  const archive = join(directory, 'test.tgz');
  await mkdir(join(root, 'frontend-dist'), { recursive: true });
  await writeFile(join(root, 'frontend-dist', 'index.html'), 'example');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'cloudflare-imgbed', version: '2.7.8' }));
  await writeFile(join(root, 'LICENSE'), 'MIT License');
  const manifest = await createBuildInfo({ root, commit: '0'.repeat(40), dirty: false, env: {} });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await prepareRegistryPackage({ root, stagingPath, manifestPath });
  const pack = () => execFileAsync('tar', ['-czf', archive, '-C', directory, 'package'], { windowsHide: true });
  return { stagingPath, archive, pack, manifest };
}

test('verifies archive entries and bytes including the hidden manifest without extracting files', async context => {
  const f = await fixture(context);
  await f.pack();
  const result = await verifyRegistryArchive(f.archive, f.stagingPath);
  assert.equal(result.fileCount, 5);
  assert.equal(result.packageVersion, f.manifest.packageVersion);
});

test('rejects archives containing backend files outside the whitelist', async context => {
  const f = await fixture(context);
  await writeFile(join(f.stagingPath, 'Dockerfile'), 'unwanted');
  await f.pack();
  await assert.rejects(verifyRegistryArchive(f.archive, f.stagingPath), /frontend whitelist/);
});

test('rejects archives with missing manifests or different asset bytes', async context => {
  const f = await fixture(context);
  const path = join(f.stagingPath, 'frontend-dist', '.sanyue-build.json');
  const manifest = await readFile(path);
  await rm(path);
  await f.pack();
  await writeFile(path, manifest);
  await assert.rejects(verifyRegistryArchive(f.archive, f.stagingPath), /frontend whitelist/);
  await f.pack();
  await writeFile(join(f.stagingPath, 'frontend-dist', 'index.html'), 'changed');
  await assert.rejects(verifyRegistryArchive(f.archive, f.stagingPath), /content mismatch/);
});

test('allows package.json JSON formatting changes without weakening asset byte checks', async context => {
  const f = await fixture(context);
  const path = join(f.stagingPath, 'package.json');
  const original = await readFile(path);
  await writeFile(path, JSON.stringify(JSON.parse(original)));
  await f.pack();
  await writeFile(path, original);
  assert.equal((await verifyRegistryArchive(f.archive, f.stagingPath)).fileCount, 5);
});

test('exports the archive named in the pack result only after checking its contents', async context => {
  const f = await fixture(context);
  const dir = dirname(f.archive);
  const packResult = join(dir, 'npm-pack.json');
  const output = join(dir, 'outputs');
  const verifier = fileURLToPath(new URL('../../.github/workflows/scripts/verify-registry-archive.mjs', import.meta.url));
  const verify = () => execFileAsync(process.execPath, [verifier,
    '--pack-result', packResult, '--staging', f.stagingPath, '--github-output', output,
  ], { windowsHide: true });
  await writeFile(packResult, JSON.stringify([{ filename: basename(f.archive) }]));
  await f.pack();
  await verify();
  assert.equal(await readFile(output, 'utf8'), `archive_path=${f.archive}\n`);

  // A pack result alone must never expose an unchecked archive to the publish step.
  await writeFile(output, '');
  await writeFile(join(f.stagingPath, 'Dockerfile'), 'not a frontend asset');
  await f.pack();
  await assert.rejects(verify(), /frontend whitelist/);
  assert.equal(await readFile(output, 'utf8'), '');
});
