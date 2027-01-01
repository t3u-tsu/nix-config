{
  inputs,
  overlays ? [ ],
}:
let
  inherit (import ./fleet.nix) defaultUser;
  inherit (inputs)
    nixpkgs
    home-manager
    agenix
    agenix-rekey
    ;
in
{
  # Builds a nixosConfiguration from a role profile plus ../hosts/<name>/default.nix;
  # extraModules are appended last so callers can override what the profile set.
  mkSystem =
    {
      name,
      configName ? name,
      system,
      username ? defaultUser,
      profile,
      extraModules ? [ ],
    }:
    nixpkgs.lib.nixosSystem {
      inherit system;

      specialArgs = { inherit inputs; };

      modules = [
        {
          networking.hostName = nixpkgs.lib.mkOverride 900 name;
          my.user.name = username;
          my.identity = {
            inherit configName profile;
          };
        }
        agenix.nixosModules.default
        agenix-rekey.nixosModules.default
        home-manager.nixosModules.home-manager
        inputs.nix-index-database.nixosModules.nix-index
        {
          home-manager = {
            useGlobalPkgs = true;
            useUserPackages = true;
            backupFileExtension = "backup";
            extraSpecialArgs = { inherit inputs; };
            sharedModules = [
              inputs.nix-index-database.homeModules.nix-index
              agenix.homeManagerModules.default
              agenix-rekey.homeManagerModules.default
            ];
          };
          nixpkgs.overlays = overlays;
        }

        ../home
        ../nixos
        ../nixos/profiles/${profile}
        ../hosts/${name}/default.nix
      ]
      ++ extraModules;
    };
}
