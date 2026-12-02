{ config, lib, ... }:

let
  cfg = config.my.services.gateway;
  minecraftHostIp = (import ../../../lib/nebula-fleet.nix).nodes.shosoin-tan.ip;
in
{
  config = lib.mkIf cfg.enable {
    networking = {
      hostName = "torii-chan";

      firewall = {
        enable = true;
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

    boot.kernel.sysctl = {
      "net.ipv4.ip_forward" = 1;
      "net.ipv6.conf.all.forwarding" = 1;
    };
  };
}
