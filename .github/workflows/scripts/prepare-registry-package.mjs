import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFrontendDist } from './build-info.mjs';
import { readBuildManifest } from './build-manifest.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const defaultRoot = resolve(dirname(scriptPath), '../../..');
const defaultManifestPath = join('frontend-dist', '.sanyue-build.json');
const repositoryUrl = 'https://github.com/MarSeventh/CloudFlare-ImgBed';

function isPathWithin(parentPath, childPath) {
  const relativePath = relative(parentPath, childPath);
  return relativePath === '' || (!relativePath.startsWith(`..${sep}`)
    && relativePath !== '..' && !isAbsolute(relativePath));
}

async function copyAssets(source, destination) {
  // Do not follow symlinks out of the explicitly allowed asset directory.
  if (!(await lstat(source)).isDirectory()) throw new Error(`Not an asset directory: ${source}`);
  await mkdir(destination);
  let count = 0;
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Asset symlinks are not supported: ${entry.name}`);
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) count += await copyAssets(from, to);
    else if (entry.isFile()) {
      await copyFile(from, to);
      count += 1;
    } else throw new Error(`Unsupported asset: ${entry.name}`);
  }
  return count;
}

export async function prepareRegistryPackage(options) {
  const root = resolve(options.root || defaultRoot);
  const manifestPath = resolve(options.manifestPath || join(root, defaultManifestPath));
  const stagingPath = resolve(options.stagingPath);
  if (isPathWithin(stagingPath, root)) {
    throw new Error('Staging directory cannot be the repository or one of its parent directories.');
  }
  if (isPathWithin(root, stagingPath)) throw new Error('Staging directory must be outside the repository.');

  const manifest = await readBuildManifest(manifestPath);
  if (manifest.dirty) throw new Error('Cannot prepare a release from a dirty build.');
  const sourcePackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (sourcePackage.name !== manifest.packageName || sourcePackage.version !== manifest.version) {
    throw new Error('Package metadata does not match the build manifest.');
  }
  if (await hashFrontendDist(join(root, 'frontend-dist')) !== manifest.frontendDistSha256) {
    throw new Error('Frontend files do not match the build manifest digest.');
  }

  // Fail if staging already exists; never delete a caller-supplied path.
  await mkdir(stagingPath);
  const copiedFileCount = await copyAssets(join(root, 'frontend-dist'), join(stagingPath, 'frontend-dist'));
  if (!(await lstat(join(root, 'LICENSE'))).isFile()) throw new Error('LICENSE must be a regular file.');
  await copyFile(join(root, 'LICENSE'), join(stagingPath, 'LICENSE'));
  await writeFile(join(stagingPath, defaultManifestPath), `${JSON.stringify(manifest, null, 2)}\n`);
  if (await hashFrontendDist(join(stagingPath, 'frontend-dist')) !== manifest.frontendDistSha256) {
    throw new Error('Staged frontend files do not match the build manifest digest.');
  }

  // Deliberately do not inherit repository scripts, workspaces, dependencies or publishConfig.
  const packageJson = {
    name: manifest.packageName,
    version: manifest.packageVersion,
    description: 'Official CloudFlare-ImgBed frontend build assets for CDN distribution.',
    license: 'MIT',
    repository: { type: 'git', url: repositoryUrl },
    files: ['frontend-dist/', 'LICENSE', 'README.md'],
    publishConfig: { registry: 'https://registry.npmjs.org/', access: 'public' },
    sanyueBuild: manifest,
  };
  await writeFile(join(stagingPath, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
  await writeFile(join(stagingPath, 'README.md'), `# CloudFlare-ImgBed frontend assets

This package distributes frontend builds only. It is not a backend server or a CLI.
Source and license: ${repositoryUrl}

- Latest successfully published main build: \`${manifest.packageName}@assets\`.
- This immutable build: \`${manifest.packageName}@${manifest.packageVersion}\`.
- Assets: \`frontend-dist/\`; build identity: \`frontend-dist/.sanyue-build.json\`.

Pin the exact version when serving assets for a particular deployment; the assets tag can change.
`);
  return { copiedFileCount, manifest, stagingPath };
}

async function main() {
  const args = process.argv.slice(2);
  const options = { root: defaultRoot };
  const names = { '--root': 'root', '--manifest': 'manifestPath', '--staging': 'stagingPath' };
  for (let index = 0; index < args.length; index += 2) {
    if (!names[args[index]] || !args[index + 1] || args[index + 1].startsWith('--')) {
      throw new Error(`Invalid argument: ${args[index]}`);
    }
    options[names[args[index]]] = args[index + 1];
  }
  if (!options.stagingPath) throw new Error('--staging is required.');
  options.root = resolve(options.root);
  options.stagingPath = resolve(options.root, options.stagingPath);
  if (options.manifestPath) options.manifestPath = resolve(options.root, options.manifestPath);
  const result = await prepareRegistryPackage(options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main().catch(error => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
