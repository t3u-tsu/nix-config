{
  config,
  pkgs,
  lib,
  ...
}:

{
  options.my.nixpkgs.permittedInsecurePackageNames = lib.mkOption {
    type = lib.types.listOf lib.types.str;
    default = [ ];
    description = "Package pnames permitted despite knownVulnerabilities via allowInsecurePredicate.";
  };

  config = {
    nixpkgs.config = lib.mkIf (config.my.nixpkgs.permittedInsecurePackageNames != [ ]) {
      allowInsecurePredicate =
        pkg: builtins.elem (lib.getName pkg) config.my.nixpkgs.permittedInsecurePackageNames;
    };

    nix = {
      settings = {
        experimental-features = [
          "nix-command"
          "flakes"
        ];
        trusted-users = [
          "root"
          "@wheel"
        ];

        auto-optimise-store = true;
      };

      gc = {
        automatic = true;
        dates = "weekly";
        options = "--delete-older-than 14d";
      };
    };

    boot.binfmt.emulatedSystems = lib.optional pkgs.stdenv.hostPlatform.isx86_64 "aarch64-linux";
  };
}
