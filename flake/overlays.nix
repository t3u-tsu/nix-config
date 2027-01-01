{ inputs, lib, ... }:
{
  flake.overlays.default = lib.composeManyExtensions [
    # ffado / libcamera / roc-toolkit are broken on 32-bit, so disable them there.
    (final: prev: {
      pkgsi686Linux = prev.pkgsi686Linux // {
        pipewire = prev.pkgsi686Linux.pipewire.override {
          ffadoSupport = false;
          ffado = null;
          libcamera = prev.pkgsi686Linux.libcamera.overrideAttrs (old: {
            meta = (old.meta or { }) // {
              platforms = [ ];
            };
          });
          rocSupport = false;
          roc-toolkit = null;
        };
      };
    })

    (final: prev: {
      unstable = import inputs.nixpkgs-unstable {
        inherit (prev.stdenv.hostPlatform) system;
        config = {
          allowUnfree = true;
          # Required by unstable.zotero (embeds prebuilt Firefox ESR 140 runtime).
          permittedInsecurePackages = [
            "firefox-esr-140-bin-unwrapped-140.17.0esr"
          ];
        };
      };

      oils-for-unix = final.unstable.oils-for-unix;
      # Track unstable so desktop IPC stays compatible with the auto-updating browser extension.
      bitwarden-desktop = final.unstable.bitwarden-desktop;
      # Avoid building firefox-esr-140 from source on stable.
      zotero = final.unstable.zotero;

      tree-sitter-grammars = prev.tree-sitter-grammars // {
        tree-sitter-julia = prev.tree-sitter-grammars.tree-sitter-julia.overrideAttrs (old: {
          nativeBuildInputs = (old.nativeBuildInputs or [ ]) ++ [
            prev.tree-sitter
            prev.nodejs
          ];
          patches = (old.patches or [ ]) ++ [ ./patches/tree-sitter-julia-juxtaposition.patch ];
          preBuild = (old.preBuild or "") + ''
            tree-sitter generate
          '';
        });
      };
    })

    inputs.nur-packages.overlays.default
    inputs.nur-packages.overlays.ysh-writers
  ];
}
