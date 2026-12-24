{
  description = "T3 Code fork: desktop and server packages for NixOS";

  # The nixpkgs revision supplies the recipe (pkgs/by-name/t3/t3code) and the
  # toolchain (electron, node, pnpm). Moving it changes every store path, so
  # machines that take these packages download them again from the cache.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/5a700bfd36e136fcf3458fd19a896fdda3efd891";

  outputs =
    {
      self,
      nixpkgs,
    }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      inherit (pkgs) lib;
      base = lib.importJSON ./fork/base.json;

      # The build files of this fork stay out of the source, so a workflow
      # edit does not rebuild T3.
      src = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.difference ./. (
          lib.fileset.unions [
            ./.github
            ./fork
            ./flake.nix
            ./flake.lock
          ]
        );
      };

      # The recipe takes its Node and pnpm from this nixpkgs, and its Rust
      # helpers from `src`.
      unwrapped = pkgs.t3code.unwrapped.overrideAttrs (
        final: prev: {
          inherit (base) version;
          inherit src;
          # The recipe's one patch points browser previews at nixpkgs'
          # Chromium, which these packages leave out for its size.
          patches = [ ];
          pnpmDeps = pkgs.fetchPnpmDeps {
            inherit (final)
              pname
              version
              src
              pnpmWorkspaces
              prePnpmInstall
              ;
            pnpm = pkgs.pnpm_12;
            fetcherVersion = 5;
            hash = base.pnpmDepsHash;
          };
        }
      );
    in
    {
      packages.${system} = {
        # The desktop app and its bundled server, with the Codex CLI on PATH
        # as nixpkgs ships it.
        desktop = pkgs.t3code.override {
          t3code-unwrapped = unwrapped;
          browser = null;
        };
        # The same build for a headless `t3` server, without Codex.
        server = pkgs.t3code.override {
          t3code-unwrapped = unwrapped;
          browser = null;
          enableCodex = false;
        };
        # The t3-keeper modules the server spawns Claude through when
        # T3_KEEPER_SOCKET is set, for a keeper service run beside it.
        t3-keeper-src = pkgs.runCommand "t3-keeper-src-${base.version}" { } ''
          install -D -m 644 -t "$out/src" ${./apps/server/src/t3Keeper}/*.mjs
        '';
        default = self.packages.${system}.desktop;
      };
    };
}
