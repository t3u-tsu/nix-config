# nebula0: subnet 10.115.64.0/18, UDP 4242 on redundant Lighthouses/Relays
# (torii-chan-sbc, torii-chan-gcp).

{ config, lib, ... }:

let
  networkName = "nebula0";
  serviceUser = "nebula-${networkName}";

  cfg = config.my.networking.nebula;
  fleet = (import ../../lib/fleet.nix).nebula;
  nodeInfo = fleet.nodes.${cfg.nodeName} or null;

  inboundRules = [
    {
      proto = "icmp";
      host = "any";
    }
  ]
  ++ map (
    r:
    {
      inherit (r) proto port;
    }
    // lib.optionalAttrs (r.group != null) { groups = [ r.group ]; }
    // lib.optionalAttrs (r.host != null) { inherit (r) host; }
    // lib.optionalAttrs (r.cidr != null) { inherit (r) cidr; }
  ) cfg.extraInbound;
in
{
  options.my.networking.nebula = {
    enable = lib.mkEnableOption "Nebula mesh VPN (nebula0)";

    nodeName = lib.mkOption {
      type = lib.types.str;
      default = config.networking.hostName;
      description = "Fleet node name used to look up Nebula IP, groups, cert, and key.";
    };

    ip = lib.mkOption {
      type = lib.types.str;
      default = if nodeInfo != null then nodeInfo.ip else "";
      example = "10.115.64.1";
      description = "Nebula IP of this node (must match the signed certificate).";
    };

    mtu = lib.mkOption {
      type = lib.types.int;
      default = 1320;
      description = ''
        Common tun MTU for ALL nodes. In a P2P mesh the sender's tun MTU sets the
        packet size, so every node must agree. 1320 = min path MTU 1380 - 60 (Nebula).
        Boundary value: confirm with `ping -M do` over mobile links and drop to
        1300 if unstable.
      '';
    };

    isLighthouse = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether this node is a Lighthouse.";
    };

    isRelay = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether this node is a Relay.";
    };

    lighthouses = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = fleet.lighthouseIps;
      description = "Nebula IPs of the Lighthouses.";
    };

    relays = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = fleet.lighthouseIps;
      description = "Nebula IPs of the Relays.";
    };

    staticHostMap = lib.mkOption {
      type = lib.types.attrsOf (lib.types.listOf lib.types.str);
      default = fleet.lighthouseEndpoints;
      description = "Mapping of Lighthouse Nebula IPs to their public host:port endpoints.";
    };

    advertiseAddrs = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = lib.optional (nodeInfo != null && nodeInfo ? endpoint) nodeInfo.endpoint;
      description = "Addresses this Lighthouse advertises to peers.";
    };

    blocklist = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Revoked certificate fingerprints (pki.blocklist). Apply manually to all hosts.";
    };

    extraInbound = lib.mkOption {
      description = "Extra inbound Nebula firewall rules (services deployed on this host).";
      default = [ ];
      type = lib.types.listOf (
        lib.types.submodule {
          options = {
            port = lib.mkOption {
              type = lib.types.port;
              description = "Destination port.";
            };
            proto = lib.mkOption {
              type = lib.types.enum [
                "tcp"
                "udp"
                "any"
              ];
              default = "tcp";
              description = "Protocol.";
            };
            group = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Allow only from the given Nebula group.";
            };
            host = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Allow only from this Nebula certificate node name (use cidr for IP ranges).";
            };
            cidr = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Allow only from this CIDR.";
            };
          };
        }
      );
    };
  };

  config = lib.mkMerge [
    (lib.mkIf (nodeInfo != null) {
      my.networking.nebula.enable = lib.mkDefault true;
    })
    (lib.mkIf cfg.enable {
      services.nebula.networks.${networkName} = {
        enable = true;
        inherit (cfg) isLighthouse isRelay;

        # Node and CA certificates are public; only the node key is secret.
        ca = ./nebula/ca.crt;
        cert = ../../hosts/${cfg.nodeName}/nebula.crt;
        key = config.age.secrets.nebula_key.path;

        lighthouses = if cfg.isLighthouse then [ ] else cfg.lighthouses;

        relays = if cfg.isLighthouse then [ ] else lib.optionals (!cfg.isRelay) cfg.relays;

        staticHostMap =
          if cfg.isLighthouse then lib.removeAttrs cfg.staticHostMap [ cfg.ip ] else cfg.staticHostMap;

        tun.device = networkName;

        listen = {
          host = "[::]";
          port = 4242;
        };

        firewall = {
          inbound = inboundRules;
          outbound = [
            {
              proto = "any";
              port = "any";
              host = "any";
            }
          ];
        };

        settings = {
          tun.mtu = cfg.mtu;
          pki.blocklist = cfg.blocklist;
          static_map = {
            cadence = "30s";
            lookup_timeout = "5s";
            network = "ip4";
          };
          punchy = {
            punch = true;
            respond = true;
          };
        }
        // lib.optionalAttrs cfg.isLighthouse {
          lighthouse.advertise_addrs = cfg.advertiseAddrs;
        };
      };

      networking.firewall.trustedInterfaces = [ networkName ];

      # Wait for NTP sync so RTC-less hosts (e.g. Orange Pi Zero 3) do not reject
      # certificates as not-yet-valid on cold boot.
      systemd.services."nebula@${networkName}" = {
        after = [ "time-sync.target" ];
        wants = [ "time-sync.target" ];
      };

      age.secrets.nebula_key = {
        rekeyFile = ../../secrets/master/hosts/${cfg.nodeName}/nebula_key.age;
        group = serviceUser;
        mode = "0440";
      };
    })
  ];
}
