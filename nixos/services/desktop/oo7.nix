{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.desktop.oo7;

  oo7InitCredential = pkgs.writeYshApplication {
    name = "oo7-init-credential";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.openssl
      config.systemd.package
    ];
    text = ''
      var config_home = get(ENV, 'XDG_CONFIG_HOME', "")
      if (len(config_home) === 0) {
        setvar config_home = "$[ENV.HOME]/.config"
      }
      var cred_dir = "$config_home/credstore.encrypted"
      var cred_file = "$cred_dir/oo7.keyring-encryption-password"
      if test -e $cred_file {
        exit 0
      }
      install -d -m 0700 $cred_dir
      umask 077
      var tmp = $(mktemp "$cred_file.tmp.XXXXXX")
      trap --add EXIT { rm -f $tmp }
      openssl rand -base64 32 | tr -d '\n' | systemd-creds encrypt --user --name=oo7.keyring-encryption-password - $tmp
      chmod 0600 $tmp
      mv $tmp $cred_file
    '';
  };
in
{
  options.my.services.desktop.oo7 = {
    enable = lib.mkEnableOption "oo7 Freedesktop Secret Service daemon";
  };

  config = lib.mkIf cfg.enable {
    services = {
      # Override niri-flake's gnome-keyring (and its gcr-ssh-agent) so oo7-daemon
      # owns org.freedesktop.secrets without D-Bus or SSH agent conflicts.
      gnome = {
        gnome-keyring.enable = lib.mkForce false;
        gcr-ssh-agent.enable = lib.mkForce false;
      };
      dbus.packages = [ pkgs.oo7-server ];
    };
    systemd.packages = [ pkgs.oo7-server ];

    # oo7-server 0.7.1's user unit executes /run/wrappers/bin/oo7-daemon.
    security.wrappers.oo7-daemon = {
      owner = "root";
      group = "root";
      capabilities = "cap_ipc_lock=ep";
      source = "${pkgs.oo7-server}/libexec/oo7-daemon";
    };

    # asDropin preserves the packaged ExecStart and ImportCredential;
    # ConditionUser skips system sessions and RUST_LOG=warn silences lock-screen polling.
    systemd.user = {
      targets.default.wants = [ "oo7-daemon.service" ];
      services.oo7-init-credential = {
        description = "Initialize encrypted oo7 keyring credential on first boot";
        before = [ "oo7-daemon.service" ];
        wantedBy = [
          "default.target"
          "oo7-daemon.service"
        ];
        unitConfig = {
          ConditionPathExists = "!%E/credstore.encrypted/oo7.keyring-encryption-password";
          ConditionUser = "!@system";
        };
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          ExecStart = "${oo7InitCredential}/bin/oo7-init-credential";
        };
      };
      services.oo7-daemon = {
        overrideStrategy = "asDropin";
        unitConfig.ConditionUser = "!@system";
        environment.RUST_LOG = "warn";
      };
    };

    programs.seahorse.enable = true;
    environment.systemPackages = [
      pkgs.oo7
      pkgs.libsecret
    ];
  };
}
