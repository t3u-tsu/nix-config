{
  config,
  lib,
  pkgs,
  inputs,
  ...
}:

let
  cfg = config.my.services.scanning;

  netDeviceOpts =
    { name, ... }:
    {
      options = {
        name = lib.mkOption {
          type = lib.types.nonEmptyStr;
          default = name;
          description = "The name the network scanner will be referred to.";
        };
        model = lib.mkOption {
          type = lib.types.nonEmptyStr;
          example = "DCP-750CN";
          description = "Scanner model as quoted in Brsane2.ini or models2/*.ini.";
        };
        ip = lib.mkOption {
          type = lib.types.nullOr lib.types.nonEmptyStr;
          default = null;
          example = "192.168.42.60";
          description = "IPv4 address of the scanner; set exactly one of ip or nodename.";
        };
        nodename = lib.mkOption {
          type = lib.types.nullOr lib.types.nonEmptyStr;
          default = null;
          example = "scanner.example.org";
          description = "Hostname of the scanner; set exactly one of ip or nodename.";
        };
      };
    };
in
{
  imports = [
    inputs.nur-packages.nixosModules.brscan2
  ];

  options.my.services.scanning = {
    enable = lib.mkEnableOption "SANE scanning with the Brother brscan2 backend";
    netDevices = lib.mkOption {
      type = lib.types.attrsOf (lib.types.submodule netDeviceOpts);
      default = { };
      example = {
        DCP750CN = {
          model = "DCP-750CN";
          ip = "192.168.42.117";
        };
      };
      description = ''
        Network scanners registered in brsanenetdevice2.cfg.
        Each device needs exactly one of ip or nodename.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    hardware.sane.brscan2 = {
      enable = true;
      package = pkgs.brscan2;
      inherit (cfg) netDevices;
    };

    # uaccess ACLs already grant seat users access to the scanner USB node;
    # this covers non-seat use (e.g. scripts run from SSH).
    my.user.extraGroups = [ "scanner" ];
  };
}
