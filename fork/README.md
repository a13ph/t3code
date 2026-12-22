# Fork release builds

Each `fork-release-<version>` branch is an upstream release tag with
this fork's `public-*` branches merged on top, plus the files that
build it. A push to any `fork-release*` branch runs the workflows:

- `flake.nix`: the `desktop`, `server` (no Codex) and `t3-keeper-src`
  packages for NixOS, from nixpkgs' T3 Code recipe.
- `.github/workflows/fork-nix.yml`: builds them and pushes them to the
  `a13ph-t3code` Cachix cache.
- `.github/workflows/fork-android.yml`: the signed arm64 APK.
- `.github/workflows/fork-windows.yml`: the unsigned Windows x64
  installer, packaged by upstream's `release-desktop.yml`.

The APK and the installer go to one GitHub Release per commit of the
branch, tagged `t3-<version>-<commit>`.

# Moving to a new upstream release

1. Make a new `fork-release-<version>` branch from the new tag and put
   the ported `public-*` branches onto it.
2. Bring this commit's files over.
3. In `fork/base.json`, set:
   - `upstreamTag` to the tag
   - `version` to the tag without its `v`, or, for a nightly tag, to
     `<next release>-fork.<date>`: a version ending in
     `-nightly.<date>.<number>` builds upstream's Nightly app, with
     another name, icon and update feed
   - `pnpmLockSha256` to the `sha256sum` of `pnpm-lock.yaml`
4. In `flake.nix`, move `nixpkgs` to a revision whose `t3code` recipe is
   the closest to the new release. Its Node must be the one in
   `engines.node` of `package.json`.
5. Set `pnpmDepsHash` to `lib.fakeHash`'s value, run
   `nix build .#desktop`, and take the hash it reports.
6. When the release changed `Cargo.lock` under `native/` since the
   recipe's version, override that helper's `cargoHash` too.

`fork/check-base.sh` runs first in every workflow. It fails when
`base.json` does not match the tag or the lockfile.
