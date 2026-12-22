import { readFile } from 'node:fs/promises';
import { validateBuildManifest } from '../../../functions/utils/assetBuild.js';

export { createPackageVersion, validateBusinessVersion, validateBuildManifest } from '../../../functions/utils/assetBuild.js';

export async function readBuildManifest(path) {
  return validateBuildManifest(JSON.parse(await readFile(path, 'utf8')));
}
