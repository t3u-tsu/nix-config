{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.scanning;
in
{
  options.my.services.scanning = {
    enable = lib.mkEnableOption "SANE scanning with the Brother brscan2 backend";
  };

  config = lib.mkIf cfg.enable {
    hardware.sane = {
      enable = true;
      extraBackends = [ pkgs.brscan2 ];
    };

    # The brscan2 backend opens /usr/local/Brother/sane/{Brsane2.ini,models2},
    # a fixed path environment.etc cannot map.
    systemd.tmpfiles.rules = [
      "L+ /usr/local/Brother/sane - - - - ${pkgs.brscan2}/usr/local/Brother/sane"
    ];

    # uaccess ACLs already grant seat users access to the scanner USB node;
    # this covers non-seat use (e.g. scripts run from SSH).
    my.user.extraGroups = [ "scanner" ];
  };
}
