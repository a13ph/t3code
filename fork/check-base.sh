#!/usr/bin/env bash
# Checks that fork/base.json describes the upstream release this branch sits
# on: upstreamTag is the newest upstream tag reachable from HEAD, and the pnpm
# deps hash was taken from the pnpm-lock.yaml checked out now. A stale
# pnpmDepsHash would let Nix reuse the old base's dependencies.
# Prints the version on success.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(jq -r .version fork/base.json)"
upstream_tag="$(jq -r .upstreamTag fork/base.json)"
lock_sha="$(jq -r .pnpmLockSha256 fork/base.json)"
# The fork holds only the tags upstream had when it was forked. The tag is
# fetched, not pushed: a pushed release tag would start upstream's release.yml.
if ! git rev-parse -q --verify "refs/tags/$upstream_tag" >/dev/null; then
  git fetch --quiet --no-tags https://github.com/pingdotgg/t3code "refs/tags/$upstream_tag:refs/tags/$upstream_tag"
fi
tag="$(git describe --tags --abbrev=0 --match 'v[0-9]*' HEAD)"
if [[ "$tag" != "$upstream_tag" ]]; then
  echo "fork/base.json says $upstream_tag, but the newest upstream tag under HEAD is $tag." >&2
  echo "Set upstreamTag and version for it, and pnpmDepsHash to the hash nix reports for the new lockfile." >&2
  exit 1
fi
# The apps read a version ending in -nightly.<date>.<number> as upstream's
# Nightly: another name, icon and update feed.
if [[ "$version" =~ -(nightly|preview)\. ]]; then
  echo "version $version would build upstream's Nightly app. Use <next release>-fork.<date>." >&2
  exit 1
fi
actual_sha="$(sha256sum pnpm-lock.yaml | cut -d' ' -f1)"
if [[ "$actual_sha" != "$lock_sha" ]]; then
  echo "pnpm-lock.yaml changed since pnpmDepsHash was taken (sha256 $actual_sha)." >&2
  echo "Set pnpmLockSha256 to it and pnpmDepsHash to lib.fakeHash, then take the hash nix reports." >&2
  exit 1
fi
echo "$version"
