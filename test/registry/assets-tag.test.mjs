import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { createPackageVersion } from '../../.github/workflows/scripts/build-manifest.mjs';
import { selectAssetsVersion, planAssetsUpdate, readMainHistory } from '../../.github/workflows/scripts/select-assets-version.mjs';
import { inspectRegistryVersion } from '../../.github/workflows/scripts/check-registry-version.mjs';

const execFileAsync = promisify(execFile);
const packageName = 'cloudflare-imgbed';
const older = 'a'.repeat(40);
const newer = 'b'.repeat(40);
const newest = 'c'.repeat(40);
const offMain = 'd'.repeat(40);
function published(commit, version = '2.7.8') {
  const packageVersion = createPackageVersion(version, commit);
  return {
    name: packageName, version: packageVersion,
    sanyueBuild: {
      schemaVersion: 1, packageName, version, commit, buildId: commit.slice(0, 20),
      packageVersion, dirty: false, frontendDistSha256: 'e'.repeat(64),
    },
  };
}
function options(packages, current, required = packages[0]) {
  return {
    packageName, history: [newest, newer, older],
    versions: Object.fromEntries(packages.map(p => [p.version, p])),
    currentVersion: current?.version, requiredVersion: required.version,
    requiredCommit: required.sanyueBuild.commit,
  };
}

test('an older build finishing late cannot move assets back from a newer main commit', () => {
  const a = published(older, '9.0.0');
  const b = published(newer, '2.7.8');
  const result = selectAssetsVersion(options([a, b], b, a));
  assert.equal(result.packageVersion, b.version);
  assert.equal(result.shouldUpdate, false);
});

test('selects the newest published main commit, not main HEAD, SemVer, tag or publication order', () => {
  const a = published(older, '9.0.0');
  const b = published(newer, '2.7.8');
  const outside = published(offMain, '99.0.0');
  const result = selectAssetsVersion(options([outside, b, a], a, a));
  assert.equal(result.commit, newer);
  assert.equal(result.shouldUpdate, true);
});

test('a queued old tag job repairs assets to a newer published version even when it was not tagged', () => {
  const a = published(older);
  const b = published(newer);
  const result = selectAssetsVersion(options([a, b], a, a));
  assert.equal(result.packageVersion, b.version);
});

test('publish succeeded but tagging failed: rerun validates the existing build and repairs assets', async () => {
  const a = published(older);
  const b = published(newer);
  let current = a.version;
  const config = options([a, b], a, b);
  const fetchImplementation = async url => new Response(JSON.stringify(
    String(url).includes('/dist-tags') ? { assets: current } : { versions: config.versions },
  ), { status: 200 });
  const inspect = await inspectRegistryVersion(b.sanyueBuild, {
    fetchImplementation: async () => new Response(JSON.stringify(b)),
  });
  assert.equal(inspect.shouldPublish, false);
  assert.equal(inspect.shouldSkip, true);
  const firstPlan = await planAssetsUpdate({ ...config, fetchImplementation });
  assert.equal(firstPlan.shouldUpdate, true);
  const updateTag = async fail => {
    if (fail) throw new Error('simulated OIDC/tag failure');
    current = firstPlan.packageVersion;
  };
  await assert.rejects(updateTag(true), /tag failure/);
  assert.equal(current, a.version);
  const retryPlan = await planAssetsUpdate({ ...config, fetchImplementation });
  assert.equal(retryPlan.shouldUpdate, true);
  await updateTag(false);
  assert.equal(current, b.version);
  assert.equal((await planAssetsUpdate({ ...config, fetchImplementation })).shouldUpdate, false);
});

test('retries fresh package and tag lookups until the published versions are visible', async () => {
  const a = published(older);
  const b = published(newer);
  const c = published(newest);
  const config = options([a, b, c], b, c);
  const delays = [];
  let elapsed = 0;
  let lookups = 0;
  const result = await planAssetsUpdate({
    ...config,
    now: () => elapsed,
    wait: async delay => {
      delays.push(delay);
      elapsed += delay;
    },
    fetchImplementation: async url => {
      if (url.pathname.endsWith('/dist-tags')) return Response.json({ assets: b.version });
      assert.equal(url.searchParams.get('write'), 'true');
      lookups++;
      if (lookups === 1) return new Response(null, { status: 404 });
      if (lookups === 2) return Response.json({ versions: { [a.version]: a } });
      if (elapsed < 252_000) return Response.json({ versions: { [c.version]: c } });
      return Response.json({ versions: config.versions });
    },
  });
  assert.deepEqual(delays.slice(0, 3), [2000, 4000, 8000]);
  assert.equal(Math.max(...delays), 60_000);
  assert.ok(elapsed >= 252_000 && elapsed < 312_000);
  assert.equal(result.packageVersion, c.version);
  assert.equal(result.shouldUpdate, true);
});

test('fails closed for persistently stale registry views, invalid identity and off-main completed builds', async () => {
  const a = published(older);
  const b = published(newer);
  const config = options([a], b, a);
  let elapsed = 0;
  const clock = {
    now: () => elapsed,
    wait: async delay => { elapsed += delay; },
  };
  await assert.rejects(planAssetsUpdate({
    ...config,
    ...clock,
    fetchImplementation: async url => new Response(JSON.stringify(
      String(url).includes('/dist-tags') ? { assets: b.version } : { versions: config.versions },
    )),
  }), /views disagree.*after 10 minutes/);
  assert.equal(elapsed, 600_000);
  elapsed = 0;
  await assert.rejects(planAssetsUpdate({
    ...options([a, b], a, b), ...clock,
    fetchImplementation: async () => new Response(JSON.stringify({ versions: config.versions })),
  }), /not visible.*after 10 minutes/);
  assert.equal(elapsed, 600_000);
  assert.throws(() => selectAssetsVersion(options([published(offMain)])), /not on the current main/);
  assert.throws(() => selectAssetsVersion(options([{ ...a, sanyueBuild: { ...a.sanyueBuild, dirty: true } }])), /Invalid published/);
  assert.throws(() => selectAssetsVersion(options([{ ...a, sanyueBuild: { ...a.sanyueBuild, packageVersion: b.version } }])), /packageVersion/);
});

test('registry failures do not produce an assets update plan', async () => {
  const a = published(older);
  await assert.rejects(planAssetsUpdate({
    ...options([a]), fetchImplementation: async () => new Response('failure', { status: 503 }),
  }), /503/);
});

test('main order comes from the Git first-parent chain, not author timestamps or merged side commits', async context => {
  const root = await mkdtemp(join(tmpdir(), 'imgbed-main-order-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args) => (await execFileAsync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { windowsHide: true })).stdout.trim();
  await git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(root, 'base'), 'base');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'base', '--date=2025-01-01T00:00:00Z');
  const base = await git('rev-parse', 'HEAD');
  await git('checkout', '-q', '-b', 'feature');
  await writeFile(join(root, 'feature'), 'feature');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'feature');
  const feature = await git('rev-parse', 'HEAD');
  await git('checkout', '-q', 'main');
  await writeFile(join(root, 'main'), 'main');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'main', '--date=2020-01-01T00:00:00Z');
  const main = await git('rev-parse', 'HEAD');
  await git('merge', '--no-ff', '-m', 'merge', 'feature');
  const merge = await git('rev-parse', 'HEAD');
  const history = await readMainHistory(root, 'refs/heads/main');
  assert.deepEqual(history, [merge, main, base]);
  assert.equal(history.includes(feature), false);
});
