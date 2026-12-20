{
  config,
  lib,
  pkgs,
  utils,
  ...
}:

let
  cfg = config.my.services.desktop.tablet;
in
{
  options.my.services.desktop.tablet = {
    enable = lib.mkEnableOption "Pen tablet pad ExpressKeys and touch strips remapping";

    deviceName = lib.mkOption {
      type = lib.types.str;
      default = "Wacom Intuos3 6x8 Pad";
      description = "Exact evdev device name of the tablet pad to remap.";
    };
  };

  config = lib.mkIf cfg.enable {
    hardware.uinput.enable = true;

    systemd.services.tablet-pad-remap = {
      description = "Remap pen tablet pad ExpressKeys and touch strips";
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        ExecStart = utils.escapeSystemdExecArgs [
          (lib.getExe pkgs.intuos3-pad-remap)
          cfg.deviceName
        ];
        Restart = "on-failure";
        RestartSec = 3;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateNetwork = true;
      };
    };
  };
}
