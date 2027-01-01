{ config, lib, ... }:

let
  cfg = config.my.services.gateway;
  minecraftHostIp = (import ../../../lib/fleet.nix).nebula.nodes.shosoin-tan.ip;
in
{
  config = lib.mkIf cfg.enable {
    networking = {
      nftables.enable = true;

      firewall = {
        enable = true;
        filterForward = true;
        logRefusedConnections = false;
        logReversePathDrops = false;
      };

      nat = {
        enable = true;
        externalInterface = cfg.wanInterface;
        # MASQUERADE return traffic from the Minecraft backend (shosoin-tan).
        internalIPs = [ minecraftHostIp ];
        forwardPorts = [
          {
            proto = "tcp";
            sourcePort = 25565;
            destination = "${minecraftHostIp}:25565";
          }
        ];
      };
    };
  };
}
