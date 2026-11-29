import { readFile } from 'node:fs/promises';

const fields = [
  'schemaVersion', 'packageName', 'version', 'commit', 'buildId',
  'packageVersion', 'dirty', 'frontendDistSha256',
];
const packageNamePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const commitPattern = /^[0-9a-f]{40}$/;

export function validateBusinessVersion(version) {
  if (typeof version !== 'string' || !versionPattern.test(version)
    || !version.split('.').every(part => Number.isSafeInteger(Number(part)))) {
    throw new Error('Business version must use the stable x.y.z format without leading zeros.');
  }
  return version;
}

export function createPackageVersion(version, commit) {
  validateBusinessVersion(version);
  if (typeof commit !== 'string' || !commitPattern.test(commit)) {
    throw new Error('Build manifest commit must be 40 lowercase hexadecimal characters.');
  }
  // The g prefix makes every SHA (including 000...123) a non-numeric SemVer identifier.
  return `${version}-commit.g${commit.slice(0, 20)}`;
}

export function validateBuildManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Build manifest must be a JSON object.');
  }
  if (Object.keys(manifest).length !== fields.length
    || fields.some(field => !Object.hasOwn(manifest, field))) {
    throw new Error(`Build manifest must contain exactly: ${fields.join(', ')}.`);
  }
  if (manifest.schemaVersion !== 1) throw new Error('Build manifest schemaVersion must be 1.');
  if (typeof manifest.packageName !== 'string'
    || !packageNamePattern.test(manifest.packageName) || manifest.packageName.length > 214) {
    throw new Error('Build manifest packageName is invalid.');
  }
  const expectedVersion = createPackageVersion(manifest.version, manifest.commit);
  if (manifest.buildId !== manifest.commit.slice(0, 20)) {
    throw new Error('Build manifest buildId must match the first 20 commit characters.');
  }
  if (manifest.packageVersion !== expectedVersion) {
    throw new Error(`Build manifest packageVersion must be ${expectedVersion}.`);
  }
  if (typeof manifest.dirty !== 'boolean') throw new Error('Build manifest dirty must be a boolean.');
  if (typeof manifest.frontendDistSha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(manifest.frontendDistSha256)) {
    throw new Error('Build manifest frontendDistSha256 must be 64 lowercase hexadecimal characters.');
  }
  return manifest;
}

export async function readBuildManifest(path) {
  return validateBuildManifest(JSON.parse(await readFile(path, 'utf8')));
}
