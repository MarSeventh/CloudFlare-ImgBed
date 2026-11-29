#!/usr/bin/env bash
set -euo pipefail

# Run from the checkout. PRs, releases and the manual bootstrap use the same tarball checks.
work_dir=$(cd -- "${1:?Expected a temporary directory containing build-manifest.json}" && pwd)
shift
staging="$work_dir/registry-package"
pack_result="$work_dir/npm-pack.json"
node .github/workflows/scripts/prepare-registry-package.mjs --manifest "$work_dir/build-manifest.json" --staging "$staging"
(
  cd "$staging"
  npm pack --ignore-scripts --json --pack-destination "$work_dir" > "$pack_result"
)
node .github/workflows/scripts/verify-registry-archive.mjs \
  --pack-result "$pack_result" --staging "$staging" "$@"
