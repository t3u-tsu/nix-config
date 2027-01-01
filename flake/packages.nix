{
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
