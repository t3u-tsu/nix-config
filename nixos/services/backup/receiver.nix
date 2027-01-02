{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.backup.receiver;

  mountPointCheck = lib.optionalString (cfg.mountPoint != null) ''
    const MOUNT_POINT = ${pkgs.toYshString cfg.mountPoint}
    if ! mountpoint -q $MOUNT_POINT {
      echo "backup receiver: $MOUNT_POINT is not mounted" >&2
      exit 1
    }
  '';

  sftpServer = pkgs.writeYshApplication {
    name = "restic-sftp-server";
    runtimeInputs = [ pkgs.util-linux ];
    text = ''
      ${mountPointCheck}
      const HOME_DIR = ${pkgs.toYshString cfg.home}
      if ! test -d $HOME_DIR {
        echo "backup receiver: $HOME_DIR does not exist" >&2
        exit 1
      }
      exec ${pkgs.toYshString "${config.services.openssh.package}/libexec/sftp-server"}
    '';
  };
in
{
  options.my.services.backup.receiver = {
    enable = lib.mkEnableOption "restic backup receiver";

    user = lib.mkOption {
      type = lib.types.str;
      default = "restic-shosoin";
      description = "Unix user owning the received restic repository.";
    };

    group = lib.mkOption {
      type = lib.types.str;
      default = "restic-shosoin";
      description = "Unix group owning the received restic repository.";
    };

    home = lib.mkOption {
      type = lib.types.str;
      default = "/mnt/data/backups/shosoin-tan";
      description = "Home directory (repository root) of the receiver user.";
    };

    mountPoint = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = "/mnt/data";
      description = "Filesystem mount point that must be mounted before accepting uploads; null disables the check.";
    };

    authorizedKeys = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [
        "restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIdEMmGQ8A3+7Qlhd3uA6vUJVLWwY+XqZyCRVe9hUiZi"
      ];
      description = "SSH public keys allowed to upload backups through the receiver sftp wrapper.";
    };
  };

  config = lib.mkIf cfg.enable {
    my.networking.nebula.extraInbound = [
      {
        port = 22;
        group = "backup-client";
      }
    ];

    users.groups.${cfg.group} = { };

    users.users.${cfg.user} = {
      isNormalUser = true;
      createHome = false;
      inherit (cfg) group home;
      openssh.authorizedKeys.keys = cfg.authorizedKeys;
    };

    systemd.services.restic-receiver-home = {
      description = "Create restic receiver home directory";
      wantedBy = [ "multi-user.target" ];
      unitConfig = lib.optionalAttrs (cfg.mountPoint != null) {
        RequiresMountsFor = [ cfg.mountPoint ];
        ConditionPathIsMountPoint = cfg.mountPoint;
      };
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${pkgs.coreutils}/bin/install -d -m 0750 -o ${cfg.user} -g ${cfg.group} ${cfg.home}";
      };
    };

    services.openssh = {
      settings.AllowUsers = [ cfg.user ];
      extraConfig = lib.mkAfter ''
        Match User ${cfg.user}
          ForceCommand ${lib.getExe sftpServer}
          AllowTcpForwarding no
          X11Forwarding no
          PermitTunnel no
          AllowAgentForwarding no
      '';
    };
  };
}
