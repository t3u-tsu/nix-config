{
  ...
}:

{
  imports = [
    ./hardware.nix
    ./services
  ];

  boot.loader.grub = {
    enable = true;
    efiSupport = true;
    device = "nodev";
  };
  boot.loader.efi.canTouchEfiVariables = true;

  networking.hostId = "c0ffee01";

  my.hardware.nvidia.enable = true;
}
