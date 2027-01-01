{
  config,
  lib,
  pkgs,
  ...
}:

let
  fleet = import ../../lib/fleet.nix;
  username = config.my.user.name;
in
{
  options.my.user = {
    name = lib.mkOption {
      type = lib.types.str;
      default = fleet.defaultUser;
      description = "The primary user of the system";
    };
    extraGroups = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ "wheel" ];
      description = "Additional groups for the primary user";
    };
    authorizedKeys = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = fleet.adminAuthorizedKeys;
      description = "SSH public keys for the primary user";
    };
    shell = lib.mkOption {
      type = lib.types.package;
      default = pkgs.zsh;
      description = "Login shell for the primary user";
    };
  };

  config = {
    users = {
      mutableUsers = false;

      users.${username} = {
        isNormalUser = true;
        description = username;
        extraGroups = lib.unique ([ "wheel" ] ++ config.my.user.extraGroups);
        shell = config.my.user.shell;
        hashedPasswordFile = config.age.secrets.user_password_hash.path;
        openssh.authorizedKeys.keys = lib.mkIf config.services.openssh.enable config.my.user.authorizedKeys;
      };
    };
  };
}
