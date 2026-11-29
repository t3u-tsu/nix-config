{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.home.desktop.printing;
in
{
  options.my.home.desktop.printing = {
    enable = lib.mkEnableOption "Printing and scanning GUI tools (Simple Scan, system-config-printer)";
  };

  config = lib.mkIf cfg.enable {
    home.packages = [
      pkgs.simple-scan
      pkgs.system-config-printer
    ];
  };
}
