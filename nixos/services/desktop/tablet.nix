{
  config,
  lib,
  pkgs,
  inputs,
  ...
}:

let
  cfg = config.my.services.desktop.tablet;
in
{
  imports = [
    inputs.nur-packages.nixosModules.intuos3-pad-remap
  ];

  options.my.services.desktop.tablet = {
    enable = lib.mkEnableOption "Pen tablet pad ExpressKeys and touch strips remapping";

    deviceName = lib.mkOption {
      type = lib.types.str;
      default = "Wacom Intuos3 6x8 Pad";
      description = "Exact evdev device name of the tablet pad to remap.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.intuos3-pad-remap = {
      enable = true;
      package = pkgs.intuos3-pad-remap;
      inherit (cfg) deviceName;
      buttons = {
        btn0 = "ctrl+z";
        btn1 = "ctrl+y";
        btn2 = "hold:space";
        btn3 = "hold:leftshift";
        btn4 = "super+alt+t";
        btn5 = "super+t";
        btn7 = "ctrl+s";
      };
      leftStrip = "ctrl+wheel";
      rightStrip = "wheel";
    };
  };
}
