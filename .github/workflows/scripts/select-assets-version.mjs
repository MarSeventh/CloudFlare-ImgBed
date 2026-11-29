import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validateBuildManifest } from './build-manifest.mjs';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const defaultRoot = resolve(dirname(scriptPath), '../../..');

export async function readMainHistory(root, reference = 'refs/remotes/origin/main') {
  if (!reference.startsWith('refs/')) throw new Error('Main reference must be a full Git ref.');
  const { stdout } = await execFileAsync('git', ['-C', root, 'rev-list', '--first-parent', reference, '--'], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim().split('\n').filter(Boolean);
}

function validatePublishedVersion(packageName, version, metadata) {
  const manifest = validateBuildManifest(metadata?.sanyueBuild);
  if (manifest.packageName !== packageName || manifest.packageVersion !== version
    || metadata.name !== packageName || metadata.version !== version || manifest.dirty) {
    throw new Error(`Invalid published build identity: ${packageName}@${version}`);
  }
  return manifest;
}

export function selectAssetsVersion({ packageName, history, versions, currentVersion, requiredVersion, requiredCommit }) {
  const rank = new Map(history.map((commit, index) => [commit, index]));
  const required = validatePublishedVersion(packageName, requiredVersion, versions[requiredVersion]);
  if (required.commit !== requiredCommit || !rank.has(required.commit)) {
    throw new Error('The completed build is not on the current main first-parent history.');
  }

  let selected;
  for (const [version, metadata] of Object.entries(versions)) {
    if (!rank.has(metadata?.sanyueBuild?.commit)) continue;
    const manifest = validatePublishedVersion(packageName, version, metadata);
    const candidate = { version, commit: manifest.commit, rank: rank.get(manifest.commit) };
    if (!selected || candidate.rank < selected.rank) selected = candidate;
    else if (candidate.rank === selected.rank && candidate.version !== selected.version) {
      throw new Error('Multiple package versions claim the same main commit.');
    }
  }
  // Read dist-tags separately from the packument. If either view is stale, fail closed.
  if (currentVersion) {
    const current = validatePublishedVersion(packageName, currentVersion, versions[currentVersion]);
    if (!rank.has(current.commit)) throw new Error('Current assets tag is not on main; manual review is required.');
    if (rank.get(current.commit) < selected.rank) throw new Error('Refusing to move assets to an older main commit.');
  }
  return {
    packageSpec: `${packageName}@${selected.version}`,
    packageVersion: selected.version,
    commit: selected.commit,
    shouldUpdate: currentVersion !== selected.version,
  };
}

export async function planAssetsUpdate(options) {
  const fetchImplementation = options.fetchImplementation || globalThis.fetch;
  const registryUrl = (options.registryUrl || 'https://registry.npmjs.org/').replace(/\/?$/, '/');
  async function fetchJson(path) {
    const response = await fetchImplementation(new URL(path, registryUrl), {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Registry lookup failed: ${response.status} ${path}`);
    return response.json();
  }
  const packagePath = encodeURIComponent(options.packageName);
  const wait = options.wait ?? sleep;
  const now = options.now ?? (() => performance.now());
  const deadline = now() + 10 * 60_000;
  let delay = 2000;
  let visibilityError;
  while (true) {
    if (visibilityError) {
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error(`${visibilityError} after 10 minutes; retry the tag job.`);
      await wait(Math.min(delay, remaining));
      delay = Math.min(delay * 2, 60_000);
    }
    // npm uses write=true to request fresh package metadata before a registry write.
    const packument = await fetchJson(`${packagePath}?write=true`);
    if (!packument?.versions || !Object.hasOwn(packument.versions, options.requiredVersion)) {
      visibilityError = 'The completed package is not visible in the Registry yet';
      continue;
    }
    const tags = await fetchJson(`-/package/${packagePath}/dist-tags`);
    if (tags === null) {
      visibilityError = 'The package dist-tags are not visible in the Registry yet';
      continue;
    }
    if (typeof tags !== 'object' || Array.isArray(tags)
      || (tags.assets !== undefined && typeof tags.assets !== 'string')) {
      throw new Error('Registry returned invalid dist-tags.');
    }
    if (tags.assets && !Object.hasOwn(packument.versions, tags.assets)) {
      visibilityError = 'Registry views disagree about the current assets version';
      continue;
    }
    return selectAssetsVersion({ ...options, versions: packument.versions, currentVersion: tags.assets });
  }
}

async function main() {
  const options = { root: defaultRoot };
  const names = {
    '--root': 'root', '--registry-url': 'registryUrl', '--required-version': 'requiredVersion',
    '--required-commit': 'requiredCommit', '--github-output': 'githubOutput',
  };
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 2) {
    if (!names[args[index]] || !args[index + 1] || args[index + 1].startsWith('--')) {
      throw new Error(`Invalid argument: ${args[index]}`);
    }
    options[names[args[index]]] = args[index + 1];
  }
  if (!options.requiredVersion || !options.requiredCommit) throw new Error('Completed build identity is required.');
  const { name: packageName } = JSON.parse(await readFile(resolve(options.root, 'package.json'), 'utf8'));
  const history = await readMainHistory(options.root);
  const result = await planAssetsUpdate({ ...options, packageName, history });
  if (options.githubOutput) {
    await appendFile(options.githubOutput, `package_spec=${result.packageSpec}\nshould_update=${result.shouldUpdate}\n`);
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main().catch(error => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
