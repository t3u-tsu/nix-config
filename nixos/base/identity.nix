{ config, lib, ... }:
let
  cfg = config.my.identity;
  fleet = import ../../lib/fleet.nix;

  serverHosts = lib.filterAttrs (
    _: host: host.profile != "desktop" && host ? sshHostPubkey
  ) fleet.hosts;

  gatewayAliasHost = "${fleet.nebula.gatewayAlias}.${fleet.nebula.domain}";

  serverKnownHosts = lib.mapAttrs (name: host: {
    hostNames =
      lib.optionals (fleet.nebula.nodes ? ${name}) (
        [
          fleet.nebula.nodes.${name}.ip
          "${name}.${fleet.nebula.domain}"
        ]
        ++ lib.optional (lib.elem name fleet.nebula.lighthouses) gatewayAliasHost
      )
      ++ [
        (host.emergencySshHost or "${name}.099102.xyz")
      ];
    publicKey = host.sshHostPubkey;
  }) serverHosts;
in
{
  options.my.identity = {
    configName = lib.mkOption {
      type = lib.types.str;
      default = config.networking.hostName;
      description = "Flake nixosConfiguration name for this host.";
    };

    profile = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Role profile name from lib/fleet.nix.";
    };
  };

  config = {
    environment.etc."nixos-config-name".text = "${cfg.configName}\n";

    users.motd = ''
      Host:    ${config.networking.hostName}
      Config:  ${cfg.configName}
      Profile: ${cfg.profile}
    '';

    programs.ssh.knownHosts = serverKnownHosts;
  };
}
