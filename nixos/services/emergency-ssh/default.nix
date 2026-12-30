{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.emergencySsh;
in
{
  options.my.services.emergencySsh = {
    enable = lib.mkEnableOption "Cloudflare Tunnel emergency SSH access";
  };

  config = lib.mkIf cfg.enable {
    systemd.services.cloudflared-emergency-ssh = {
      description = "Cloudflare Tunnel for emergency SSH";
      after = [
        "network.target"
        "network-online.target"
      ];
      wants = [
        "network.target"
        "network-online.target"
      ];
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        DynamicUser = true;
        Restart = "always";
        RestartSec = "5s";
        LoadCredential = [
          "token:${config.age.secrets.emergency_ssh_token.path}"
        ];
        ExecStart = "${pkgs.cloudflared}/bin/cloudflared tunnel --no-autoupdate run --token-file %d/token";
        NoNewPrivileges = true;
        CapabilityBoundingSet = [ "" ];
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectClock = true;
        ProtectHostname = true;
        ProtectKernelLogs = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectControlGroups = true;
        ProtectProc = "invisible";
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
          "AF_NETLINK"
        ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
        SystemCallArchitectures = "native";
        UMask = "0077";
      };
    };

    age.secrets.emergency_ssh_token = {
      rekeyFile = ../../../secrets/master/hosts/${config.networking.hostName}/emergency_ssh_token.age;
    };

    environment.etc = {
      "ssh/cloudflare_ca.pub".text = ''
        ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBAtJPFOS2FnrhSJBXk5eU6qsXlQ0G8vYqlNTxQUy7hLzjMoaVDZbNwrwZ2ApBl+mmYX6LR/sTIGb1rqjCCyPIME= open-ssh-ca@cloudflareaccess.org
      '';

      "ssh/auth_principals/${config.my.user.name}".text = ''
        ${config.my.user.name}
        ${config.my.user.name}@t3u.uk
      '';
    };

    services.openssh.settings = {
      TrustedUserCAKeys = "/etc/ssh/cloudflare_ca.pub";
      AuthorizedPrincipalsFile = "/etc/ssh/auth_principals/%u";
      Macs = [
        "hmac-sha2-512-etm@openssh.com"
        "hmac-sha2-256-etm@openssh.com"
        "umac-128-etm@openssh.com"
      ];
    };
  };
}
