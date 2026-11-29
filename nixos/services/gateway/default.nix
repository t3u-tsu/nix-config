{ lib, ... }:

{
  options.my.services.gateway = {
    enable = lib.mkEnableOption "torii-chan role: Nebula gateway + Minecraft forward";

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

    heartbeat = {
      enable = lib.mkEnableOption "SBC liveness heartbeat timer (physical SBC only; never enable on GCP standby)";

      url = lib.mkOption {
        type = lib.types.str;
        default = "https://099102.xyz/torii-chan/ping";
        description = "Heartbeat Worker endpoint URL";
      };

      interval = lib.mkOption {
        type = lib.types.str;
        default = "30s";
        description = "Systemd timer interval between heartbeat pings";
      };
    };

    metrics = {
      enable = lib.mkEnableOption "GCP standby metrics reporter (sends system metrics only; never affects failover liveness)";

      url = lib.mkOption {
        type = lib.types.str;
        default = "https://099102.xyz/torii-chan/metrics";
        description = "Standby metrics Worker endpoint URL";
      };

      interval = lib.mkOption {
        type = lib.types.str;
        default = "30s";
        description = "Systemd timer interval between metrics reports";
      };
    };
  };

  imports = [
    ./firewall.nix
    ./hardening.nix
    ./nebula.nix
    ./ssh.nix
    ./heartbeat.nix
  ];
}
