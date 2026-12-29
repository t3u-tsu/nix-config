# Shared settings for the physical SBC torii-chan variants (hdd, sd, sd-installer).
{ lib, ... }:

{
  networking.hostName = lib.mkDefault "torii-chan";
  my.services.emergencySsh.enable = true;
}
