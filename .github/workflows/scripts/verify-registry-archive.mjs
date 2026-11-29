import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readBuildManifest } from './build-manifest.mjs';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);

async function assetFiles(directory, prefix = 'frontend-dist') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await assetFiles(join(directory, entry.name), path));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`Unsupported staged asset: ${path}`);
  }
  return files;
}

export async function verifyRegistryArchive(archivePath, stagingPath) {
  const expected = ['LICENSE', 'README.md', 'package.json', ...await assetFiles(join(stagingPath, 'frontend-dist'))].sort();
  const runTar = async args => (await execFileAsync('tar', args, {
    encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  })).stdout;
  const paths = (await runTar(['-tzf', archivePath])).toString('utf8').trim().split(/\r?\n/);
  const directories = new Set(['package/']);
  for (const path of expected) {
    const parts = `package/${path}`.split('/');
    for (let index = 1; index < parts.length; index += 1) directories.add(`${parts.slice(0, index).join('/')}/`);
  }
  for (const path of paths.filter(path => path.endsWith('/'))) {
    assert.ok(directories.has(path), `Unexpected archive directory: ${path}`);
  }
  const files = paths.filter(path => !path.endsWith('/')).sort();
  assert.deepEqual(files, expected.map(path => `package/${path}`).sort(), 'Archive must contain exactly the frontend whitelist.');
  // Read entries to stdout only: never extract archive paths onto the filesystem.
  for (const path of expected) {
    const actual = await runTar(['-xOzf', archivePath, `package/${path}`]);
    const expectedContent = await readFile(join(stagingPath, path));
    if (path === 'package.json') {
      // Package managers may reserialize package.json (for example, its final newline).
      assert.deepEqual(JSON.parse(actual), JSON.parse(expectedContent), 'Archive package metadata mismatch.');
    } else {
      assert.deepEqual(actual, expectedContent, `Archive content mismatch: ${path}`);
    }
  }
  const manifest = await readBuildManifest(join(stagingPath, 'frontend-dist', '.sanyue-build.json'));
  const metadata = JSON.parse(await readFile(join(stagingPath, 'package.json'), 'utf8'));
  assert.deepEqual(metadata.sanyueBuild, manifest);
  assert.equal(metadata.version, manifest.packageVersion);
  return { fileCount: files.length, packageVersion: manifest.packageVersion };
}

async function main() {
  const options = {};
  const names = { '--archive': 'archive', '--pack-result': 'packResult', '--staging': 'staging', '--github-output': 'githubOutput' };
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 2) {
    if (!names[args[index]] || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Invalid argument: ${args[index]}`);
    options[names[args[index]]] = args[index + 1];
  }
  if (options.packResult) {
    const result = JSON.parse(await readFile(options.packResult, 'utf8'));
    const filename = result?.[0]?.filename;
    if (result.length !== 1 || typeof filename !== 'string' || basename(filename) !== filename || !filename.endsWith('.tgz')) {
      throw new Error('Invalid npm pack result.');
    }
    options.archive = resolve(dirname(options.packResult), filename);
  }
  if (!options.archive || !options.staging) throw new Error('Archive and staging paths are required.');
  const result = await verifyRegistryArchive(options.archive, options.staging);
  if (options.githubOutput) await appendFile(options.githubOutput, `archive_path=${resolve(options.archive)}\n`);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main().catch(error => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
