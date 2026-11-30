{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.services.scanning;

  netDeviceOpts =
    { name, ... }:
    {
      options = {
        name = lib.mkOption {
          type = lib.types.str;
          default = "${name}";
          description = "The name the network scanner will be referred to.";
        };
        model = lib.mkOption {
          type = lib.types.str;
          example = "DCP-750CN";
          description = "Scanner model as quoted in Brsane2.ini or models2/*.ini.";
        };
        ip = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          example = "192.168.42.117";
          description = "IPv4 address of the scanner; set exactly one of ip or nodename.";
        };
        nodename = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          example = "scanner.example.org";
          description = "Hostname of the scanner; set exactly one of ip or nodename.";
        };
      };
    };

  brscan2SaneDir = "${pkgs.brscan2}/usr/local/Brother/sane";

  netDeviceLines = lib.concatMapStringsSep "\n" (
    dev:
    let
      address = if dev.ip != null then "IP-ADDRESS=${dev.ip}" else "NODENAME=${dev.nodename}";
    in
    "${dev.name}|${dev.model}|${address}"
  ) (lib.attrValues cfg.netDevices);

  saneDir =
    if cfg.netDevices == { } then
      brscan2SaneDir
    else
      pkgs.runCommand "brscan2-sane-dir"
        {
          inherit netDeviceLines;
        }
        ''
          mkdir -p $out
          for entry in ${brscan2SaneDir}/*; do
            entryName=$(basename "$entry")
            [ "$entryName" = brsanenetdevice2.cfg ] && continue
            ln -s "$entry" "$out/$entryName"
          done
          : > $out/brsanenetdevice2.cfg
          while IFS='|' read -r name model address; do
            pidLine=$(grep -hE "^0x[0-9a-fA-F]+,.*,[[:space:]]*\"$model\"" ${brscan2SaneDir}/Brsane2.ini ${brscan2SaneDir}/models2/*.ini | head -n 1)
            if [ -z "$pidLine" ]; then
              echo "brscan2: model \"$model\" not found in Brsane2.ini or models2/*.ini" >&2
              exit 1
            fi
            pid=$(printf '0x%x' $(( $(echo "$pidLine" | cut -d, -f1) )))
            printf 'DEVICE=%s , "%s" , 0x4f9:%s , %s \n' "$name" "$model" "$pid" "$address" >> $out/brsanenetdevice2.cfg
          done <<< "$netDeviceLines"
        '';
in
{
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
    assertions = lib.flip map (lib.attrValues cfg.netDevices) (netDev: {
      assertion = (netDev.ip != null) != (netDev.nodename != null);
      message = "my.services.scanning.netDevices.${netDev.name}: exactly one of ip or nodename must be set";
    });

    hardware.sane = {
      enable = true;
      extraBackends = [ pkgs.brscan2 ];
    };

    # The brscan2 backend opens /usr/local/Brother/sane/{Brsane2.ini,models2},
    # a fixed path environment.etc cannot map.
    systemd.tmpfiles.rules = [
      "L+ /usr/local/Brother/sane - - - - ${saneDir}"
    ];

    # uaccess ACLs already grant seat users access to the scanner USB node;
    # this covers non-seat use (e.g. scripts run from SSH).
    my.user.extraGroups = [ "scanner" ];
  };
}
