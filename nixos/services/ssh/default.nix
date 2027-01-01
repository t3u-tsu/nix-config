{ config, lib, ... }:

let
  cfg = config.my.services.ssh;

  hardenedSettings = {
    PermitRootLogin = "no";
    PasswordAuthentication = false;
    KbdInteractiveAuthentication = false;
    AllowUsers = [ config.my.user.name ];
    MaxAuthTries = 3;
    LoginGraceTime = 30;
    ClientAliveInterval = 60;
    ClientAliveCountMax = 3;
    AllowAgentForwarding = false;
    AllowTcpForwarding = false;
    PermitTunnel = false;
  };
in
{
  options.my.services.ssh = {
    enable = lib.mkEnableOption "hardened OpenSSH server";

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Open SSH ports on the firewall.";
    };

    ports = lib.mkOption {
      type = lib.types.listOf lib.types.port;
      default = [ 22 ];
      description = "TCP ports the SSH daemon listens on.";
    };

    extraSettings = lib.mkOption {
      type = lib.types.attrsOf lib.types.anything;
      default = { };
      description = "Additional sshd settings merged over the hardened defaults.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.openssh = {
      enable = true;
      inherit (cfg) openFirewall ports;
      settings = lib.mkMerge [
        hardenedSettings
        cfg.extraSettings
      ];
    };
  };
}
