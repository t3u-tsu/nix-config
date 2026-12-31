# Shared settings for the physical SBC torii-chan-sbc variants (hdd, sd, sd-installer).
{ lib, ... }:

{
  networking.hostName = lib.mkDefault "torii-chan-sbc";
  my.services.emergencySsh.enable = true;
}
