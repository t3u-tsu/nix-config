{ lib, ... }:

{
  options.my.services.gateway = {
    enable = lib.mkEnableOption "torii-chan role: Nebula gateway + DDNS + Minecraft forward";

    wanInterface = lib.mkOption {
      type = lib.types.str;
      default = "end0";
      description = "Name of the external / WAN interface used for NAT";
    };

    restrictAccess = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Expose only TCP 25565 (Minecraft) on the WAN and allow SSH only via
        the Nebula mesh. Set to false to open SSH on the WAN during initial
        provisioning; keep true in steady state.
      '';
    };

    ddns = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Update Cloudflare DNS records via ddclient";
      };

      extraDomains = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Additional Cloudflare domains to update alongside the shared gateway records";
      };
    };

    heartbeat = {
      enable = lib.mkEnableOption "SBC liveness heartbeat timer (physical SBC only; never enable on GCP standby)";

      url = lib.mkOption {
        type = lib.types.str;
        default = "https://hb.099102.xyz/ping";
        description = "Heartbeat Worker endpoint URL";
      };

      interval = lib.mkOption {
        type = lib.types.str;
        default = "2min";
        description = "Systemd timer interval between heartbeat pings (720/day at 2min stays within Cloudflare KV 1,000 writes/day free tier)";
      };
    };
  };

  imports = [
    ./firewall.nix
    ./hardening.nix
    ./nebula.nix
    ./ssh.nix
    ./ddns.nix
    ./heartbeat.nix
  ];
}
