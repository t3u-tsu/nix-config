{
  config,
  lib,
  ...
}:

{
  perSystem =
    {
      pkgs,
      system,
      ...
    }:
    {
      packages = lib.optionalAttrs (system == "x86_64-linux") {
        inherit (pkgs.extend config.flake.overlays.default) brother-dcp750cn;
      };
    };
}
