{ config, lib, ... }:

let
  cfg = config.my.networking.local-network;
in
{
  options.my.networking.local-network = {
    enable = lib.mkEnableOption "local network optimizations (LAN DNS override for torii-chan.t3u.uk and torii-chan-sbc.t3u.uk)";

    toriiChanIp = lib.mkOption {
      type = lib.types.str;
      default = "192.168.0.128";
      description = "Local IP address of torii-chan-sbc for torii-chan.t3u.uk and torii-chan-sbc.t3u.uk DNS override";
    };
  };

  config = lib.mkIf cfg.enable {
    # Point public name directly at local IP when collocated on the same router.
    networking.hosts = {
      "${cfg.toriiChanIp}" = [
        "torii-chan.t3u.uk"
        "torii-chan-sbc.t3u.uk"
      ];
    };

    # Prefer IPv4 in glibc address sorting (RFC 3484/6724).
    environment.etc."gai.conf".text = ''
      precedence  ::ffff:0:0/96  100
    '';
  };
}
