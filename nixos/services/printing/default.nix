{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.printing;
in
{
  options.my.services.printing = {
    enable = lib.mkEnableOption "CUPS server with the Brother DCP-750CN driver";
  };

  config = lib.mkIf cfg.enable {
    services.printing = {
      enable = true;
      drivers = [ pkgs.brother-dcp750cn ];
    };

    hardware.printers = {
      ensurePrinters = [
        {
          name = "DCP-750CN";
          description = "Brother DCP-750CN inkjet MFC";
          location = "USB";
          deviceUri = "usb://Brother/DCP-750CN?serial=BROA7F466195";
          model = "brdcp750cn.ppd";
          ppdOptions = {
            PageSize = "A4";
          };
        }
      ];
      ensureDefaultPrinter = "DCP-750CN";
    };

    # Queue administration through the CUPS web UI at localhost:631
    # (SystemGroup root wheel lpadmin).
    my.user.extraGroups = [ "lpadmin" ];
  };
}
