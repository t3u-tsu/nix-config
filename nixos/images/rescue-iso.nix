{
  modulesPath,
  pkgs,
  ...
}:

{
  imports = [ "${modulesPath}/installer/cd-dvd/installation-cd-minimal.nix" ];

  networking = {
    hostName = "nixos-rescue";
    # Required by ZFS on NixOS.
    hostId = "c0ffee01";
    firewall = {
      enable = true;
      allowedTCPPorts = [ 22 ];
    };
  };

  boot.supportedFilesystems = [
    "zfs"
    "btrfs"
    "ntfs"
    "vfat"
  ];

  console.keyMap = "us";

  nix.settings.experimental-features = [
    "nix-command"
    "flakes"
  ];

  services = {
    openssh = {
      enable = true;
      settings = {
        PermitRootLogin = "prohibit-password";
        PasswordAuthentication = false;
        KbdInteractiveAuthentication = false;
      };
    };

    avahi = {
      enable = true;
      nssmdns4 = true;
      openFirewall = true;
      settings.publish = {
        disable-publishing = false;
        publish-addresses = true;
      };
    };
  };

  users.users.root.openssh.authorizedKeys.keys = (import ../../lib/fleet.nix).adminAuthorizedKeys;

  isoImage.squashfsCompression = "zstd -Xcompression-level 6";

  environment.systemPackages = with pkgs; [
    rsync
    restic
    zstd
    pv
    parted
    gptfdisk
    dosfstools
    e2fsprogs
    btrfs-progs
    cryptsetup
    lvm2
    smartmontools
    nvme-cli
    hdparm
    dmidecode
    lshw
    pciutils
    usbutils
    lm_sensors
    memtester
    ethtool
    git
    neovim
    tmux
    htop
    curl
    jq
    age
    ssh-to-age
  ];

  system.stateVersion = "26.11";
}
