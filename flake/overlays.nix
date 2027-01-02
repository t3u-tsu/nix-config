{ inputs, lib, ... }:
{
  flake.overlays.default = lib.composeManyExtensions [
    (final: prev: {
      unstable = import inputs.nixpkgs-unstable {
        inherit (prev.stdenv.hostPlatform) system;
        config = {
          allowUnfree = true;
        };
      };

      oils-for-unix = final.unstable.oils-for-unix;
      # Track unstable so desktop IPC stays compatible with the auto-updating browser extension.
      bitwarden-desktop = final.unstable.bitwarden-desktop;
    })

    inputs.t3u-nur.overlays.default
    inputs.t3u-nur.overlays.ysh-writers
  ];
}
