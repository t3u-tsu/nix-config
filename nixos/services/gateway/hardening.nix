{ config, lib, ... }:

let
  cfg = config.my.services.gateway;
in
{
  config = lib.mkIf cfg.enable {
    boot.kernel.sysctl = {
      "kernel.unprivileged_bpf_disabled" = 1;
      "net.core.bpf_jit_harden" = 2;
      "net.ipv4.conf.all.accept_redirects" = 0;
      "net.ipv4.conf.all.send_redirects" = 0;
      "net.ipv6.conf.all.accept_redirects" = 0;
    };

    networking.firewall.checkReversePath = "strict";
  };
}
