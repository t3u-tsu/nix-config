{
  config,
  lib,
  pkgs,
  ...
}:

let
  networkName = "nebula0";
  cfg = config.my.networking.internalDns;
  nebulaCfg = config.my.networking.nebula;
  fleet = (import ../../lib/fleet.nix).nebula;

  configureNebulaDns = pkgs.writeYshApplication {
    name = "nebula-internal-dns";
    runtimeInputs = [
      pkgs.iproute2
      pkgs.systemd
      pkgs.coreutils
    ];
    text = ''
      const IFACE = ${pkgs.toYshString networkName}
      const DNS_SERVERS = [${lib.concatMapStringsSep ", " pkgs.toYshString fleet.lighthouseIps}]
      const ROUTING_DOMAIN = ${pkgs.toYshString "~${fleet.domain}"}

      var ready = false
      for _ in (0 ..< 30) {
        try { ip link show $IFACE >/dev/null 2>&1 }
        if (_error.code === 0) {
          setvar ready = true
          break
        }
        sleep 1
      }

      if (not ready) {
        echo "interface $IFACE did not appear within 30s" >&2
        exit 1
      }

      resolvectl dns $IFACE @DNS_SERVERS
      resolvectl domain $IFACE $ROUTING_DOMAIN
      resolvectl default-route $IFACE false
      resolvectl llmnr $IFACE false
      resolvectl mdns $IFACE false
    '';
  };

  waitForNebulaAddr = pkgs.writeYshApplication {
    name = "wait-for-nebula-addr";
    runtimeInputs = [
      pkgs.iproute2
      pkgs.coreutils
    ];
    text = ''
      const IFACE = ${pkgs.toYshString networkName}
      const EXPECTED_IP = ${pkgs.toYshString nebulaCfg.ip}

      for _ in (0 ..< 30) {
        var addrs = ""
        shopt --unset verbose_errexit {
          try { setvar addrs = $(ip -o -4 addr show dev $IFACE 2>/dev/null) }
        }
        if (addrs.contains(" ''${EXPECTED_IP}/")) {
          exit 0
        }
        sleep 1
      }

      echo "address $EXPECTED_IP on $IFACE did not appear within 30s" >&2
      exit 1
    '';
  };

  nsRecords = lib.concatMapStringsSep "\n" (lh: "@ IN NS ${lh}.${fleet.domain}.") fleet.lighthouses;
  aRecords = lib.concatMapStringsSep "\n" (node: "${node.name} IN A ${node.ip}") fleet.fleet;

  # Each gateway advertises the shared alias as its own Nebula IP (TTL 5s)
  # so clients follow whichever Lighthouse/CoreDNS is active.
  gatewayAliasRecord = lib.optionalString (
    nebulaCfg.isLighthouse && nebulaCfg.ip != ""
  ) "${fleet.gatewayAlias} 5 IN A ${nebulaCfg.ip}";

  zoneFile = pkgs.writeText "internal.zone" (
    ''
      $ORIGIN ${fleet.domain}.
      $TTL 60
      @ IN SOA ${builtins.head fleet.lighthouses}.${fleet.domain}. hostmaster.${fleet.domain}. ( 1 3600 600 86400 60 )
      ${nsRecords}
      ${aRecords}
    ''
    + lib.optionalString (gatewayAliasRecord != "") "${gatewayAliasRecord}\n"
  );

  # Bind only to the Nebula IP to avoid colliding with systemd-resolved on 127.0.0.53:53.
  corefile = ''
    ${fleet.domain}.:53 {
        bind ${nebulaCfg.ip}
        file ${zoneFile} {
            reload 0
        }
        errors
    }
  '';
in
{
  options.my.networking.internalDns = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = nebulaCfg.enable;
      description = "Internal .internal Split DNS over Nebula (systemd-resolved client and CoreDNS on Lighthouses).";
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      {
        services.resolved = {
          enable = true;
          settings.Resolve.LLMNR = false;
        };

        systemd.services.nebula-internal-dns = {
          description = "Configure systemd-resolved Split DNS for .${fleet.domain} on ${networkName}";
          after = [
            "nebula@${networkName}.service"
            "systemd-resolved.service"
          ];
          bindsTo = [ "nebula@${networkName}.service" ];
          partOf = [ "systemd-resolved.service" ];
          wantedBy = [
            "multi-user.target"
            "nebula@${networkName}.service"
            "systemd-resolved.service"
          ];
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
            ExecStart = lib.getExe configureNebulaDns;
            Restart = "on-failure";
            RestartSec = "2s";
          };
        };
      }

      (lib.mkIf nebulaCfg.isLighthouse {
        services.coredns = {
          enable = true;
          config = corefile;
        };

        systemd.services.coredns = {
          after = [ "nebula@${networkName}.service" ];
          wants = [ "nebula@${networkName}.service" ];
          partOf = [ "nebula@${networkName}.service" ];
          serviceConfig = {
            ExecStartPre = lib.getExe waitForNebulaAddr;
            RestartSec = "2s";
          };
        };

        my.networking.nebula.extraInbound = [
          {
            port = 53;
            proto = "any";
            host = "any";
          }
        ];
      })
    ]
  );
}
