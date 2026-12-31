{
  config,
  inputs,
  lib,
  ...
}:

{
  perSystem =
    {
      system,
      ...
    }:
    {
      packages =
        let
          # The NixOS configs set nixpkgs.config.allowUnfree, but the flake-level
          # `nix flake check` evaluates packages against a plain nixpkgs.
          pkgs = import inputs.nixpkgs {
            localSystem = system;
            overlays = [ config.flake.overlays.default ];
            config.allowUnfree = true;
          };
        in
        {
          inherit (pkgs)
            intuos3-pad-remap
            niri-tablet-output
            torii-agent
            ;
        }
        // lib.optionalAttrs (system == "x86_64-linux") {
          inherit (pkgs)
            cups-brother-dcp750cn
            brscan2
            ;
        };

      # Evaluated by nix flake check without building the ISO image; still buildable via nix build .#rescue-iso.
      legacyPackages = lib.optionalAttrs (system == "x86_64-linux") {
        rescue-iso =
          (inputs.nixpkgs.lib.nixosSystem {
            inherit system;
            modules = [ ../nixos/images/rescue-iso.nix ];
          }).config.system.build.isoImage;
      };
    };
}
