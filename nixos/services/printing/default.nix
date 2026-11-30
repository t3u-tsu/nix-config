{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.printing;
  inherit (cfg) deviceUri;
in
{
  options.my.services.printing = {
    enable = lib.mkEnableOption "CUPS server with the Brother DCP-750CN driver";
    deviceUri = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "socket://192.168.42.60:9100";
      description = "CUPS device URI of the printer to ensure (USB or network); when null, no printer queue is managed.";
    };
    ppdOptions = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = {
        PageSize = "A4";
      };
      description = "PPD default options applied to the ensured printer queue, e.g. paper size or color mode.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.printing = {
      enable = true;
      drivers = [ pkgs.cups-brother-dcp750cn ];
    };

    hardware.printers = lib.mkIf (cfg.deviceUri != null) {
      ensurePrinters = [
        {
          name = "DCP-750CN";
          description = "Brother DCP-750CN inkjet multifunction printer";
          location = if lib.hasPrefix "usb://" deviceUri then "USB" else "Network";
          inherit deviceUri;
          model = "brdcp750cn.ppd";
          inherit (cfg) ppdOptions;
        }
      ];
      ensureDefaultPrinter = "DCP-750CN";
    };

    # Queue administration through the CUPS web UI at localhost:631
    # (SystemGroup root wheel lpadmin).
    my.user.extraGroups = [ "lpadmin" ];
  };
}
