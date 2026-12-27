{
  config,
  inputs,
  lib,
  ...
}:
let
  mkLib = import ../lib {
    inherit inputs;
    overlays = lib.attrValues config.flake.overlays;
  };
  fleetLib = import ../lib/fleet.nix;
  fleet = fleetLib.hosts;
  nonSystemAttrs = [
    "variants"
    "deployMode"
    "isSbc"
    "nebula"
  ];

  mkHostConfigs =
    name: host:
    let
      hostAttrs = lib.removeAttrs host nonSystemAttrs;
      mkConfig =
        variant:
        mkLib.mkSystem (
          hostAttrs
          // lib.removeAttrs variant nonSystemAttrs
          // {
            inherit name;
            extraModules = (host.extraModules or [ ]) ++ (variant.extraModules or [ ]);
          }
        );
    in
    if host ? variants then
      lib.mapAttrs' (variant: cfg: lib.nameValuePair "${name}-${variant}" (mkConfig cfg)) host.variants
    else
      { ${name} = mkConfig { }; };

  configurations = lib.concatMapAttrs mkHostConfigs fleet;

  expectedConfigCount = lib.foldl' lib.add 0 (
    lib.mapAttrsToList (
      _: host: if host ? variants then lib.length (lib.attrNames host.variants) else 1
    ) fleet
  );
in
{
  flake.nixosConfigurations =
    assert lib.length (lib.attrNames configurations) == expectedConfigCount;
    configurations;
}
