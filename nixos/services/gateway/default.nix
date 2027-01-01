{ config, lib, ... }:

let
  cfg = config.my.services.gateway;
in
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
      enable = lib.mkEnableOption "SBC liveness WebSocket agent (physical SBC only; never enable on GCP standby)";

      url = lib.mkOption {
        type = lib.types.str;
        default = "https://099102.xyz/torii-chan/ping";
        description = "Heartbeat Worker HTTP endpoint URL (used to derive wsUrl when wsUrl is null)";
      };

      wsUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Explicit WebSocket endpoint URL for the SBC agent; derived from url when null";
      };

      interval = lib.mkOption {
        type = lib.types.str;
        default = "10s";
        description = "WebSocket ping interval for the SBC agent";
      };
    };

    metrics = {
      enable = lib.mkEnableOption "GCP standby WebSocket agent (reports metrics on demand; never affects failover liveness)";

      url = lib.mkOption {
        type = lib.types.str;
        default = "https://099102.xyz/torii-chan/metrics";
        description = "Standby metrics Worker HTTP endpoint URL (used to derive wsUrl when wsUrl is null)";
      };

      wsUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Explicit WebSocket endpoint URL for the GCP agent; derived from url when null";
      };

      interval = lib.mkOption {
        type = lib.types.str;
        default = "30s";
        description = "WebSocket ping interval for the GCP agent";
      };
    };
  };

  imports = [
    ./firewall.nix
    ./hardening.nix
    ./nebula.nix
    ./heartbeat.nix
  ];

  config = lib.mkIf cfg.enable {
    my.services.ssh = {
      enable = lib.mkDefault true;
      ports = [ 22 ];
      openFirewall = !cfg.restrictAccess;
    };
  };
}
