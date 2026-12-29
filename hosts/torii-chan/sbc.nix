# SBC platform layer (Orange Pi Zero3): SD/HDD boot chain, extlinux loader and
# static LAN networking for the shared torii-chan role.
{
  ...
}:

{
  imports = [
    ../../nixos/profiles/sbc
  ];

  age.rekey.hostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIODzxyWE9uLqb2HNTmzvVUgo0s4GCMewp/XjloXXU469";

  my.services.gateway.heartbeat.enable = true;

  boot.loader = {
    generic-extlinux-compatible.enable = true;
    grub.enable = false;
  };

  # sunxi-wdt max_timeout is 16s, so 15s is the safe maximum to reset on root hang.
  systemd.settings.Manager.RuntimeWatchdogSec = "15s";

  networking = {
    useDHCP = false;

    interfaces.end0 = {
      useDHCP = false;
      ipv4.addresses = [
        {
          address = "192.168.0.128";
          prefixLength = 24;
        }
      ];
      macAddress = "36:43:64:11:45:14";
    };

    defaultGateway = "192.168.0.1";
    nameservers = [
      "1.1.1.1"
      "8.8.8.8"
    ];
  };
}
