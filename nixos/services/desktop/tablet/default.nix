{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.desktop.tablet;

  wacomPadRemap =
    pkgs.runCommand "wacom-pad-remap"
      {
        nativeBuildInputs = [ pkgs.stdenv.cc ];
      }
      ''
        mkdir -p $out/bin
        cc -O2 -Wall -Wextra -Werror ${./wacom-pad-remap.c} -o $out/bin/wacom-pad-remap
      '';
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
        ExecStart = "${wacomPadRemap}/bin/wacom-pad-remap ${lib.escapeShellArg cfg.deviceName}";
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
