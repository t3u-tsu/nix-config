# Installer SD card image for the Orange Pi Zero3: provisions the production SD
# (torii-chan-sbc-sd) or HDD (torii-chan-sbc-hdd) config, so no production services run.
# The temporary password logs in as t3u (SSH) / root (local console) and is only
# valid in the live environment (build via ./build-sd-image.ysh).
{
  config,
  lib,
  pkgs,
  modulesPath,
  ...
}:

let
  username = config.my.user.name;
  envTempPasswordHash = builtins.getEnv "TORII_INSTALLER_TEMP_PASSWORD_HASH";
  tempPasswordHash = if envTempPasswordHash != "" then envTempPasswordHash else null;
in
{
  imports = [
    (modulesPath + "/installer/sd-card/sd-image-aarch64.nix")
  ];

  # Uncompressed: faster to build and flash
  sdImage.compressImage = false;

  sdImage.postBuildCommands = ''
    echo "Writing U-Boot to image..."
    dd if=${pkgs.ubootOrangePiZero3}/u-boot-sunxi-with-spl.bin of=$img bs=1024 seek=8 conv=notrunc
  '';

  my = {
    services = {
      gateway.enable = lib.mkForce false;
      emergencySsh.enable = lib.mkForce false;
    };
    networking.nebula.enable = lib.mkForce false;
  };

  networking.firewall = {
    enable = true;
    allowedTCPPorts = [ 22 ];
    allowedUDPPorts = [ ];
    logRefusedConnections = false;
  };

  services.openssh = {
    enable = true;
    settings = {
      PermitRootLogin = "prohibit-password";
      PasswordAuthentication = true;
      KbdInteractiveAuthentication = false;
    };
  };

  age = {
    rekey = {
      localStorageDir = ../../secrets/rekeyed/hosts/torii-chan-sbc-sd-installer;
      # Override the inherited production hostPubkey with agenix-rekey's dummy key
      # so this installer stays out of `agenix rekey` and uses placeholder secrets.
      hostPubkey = lib.mkForce "age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq";
    };

    secrets = {
      deploy_key.enable = lib.mkForce false;
      user_password_hash.enable = lib.mkForce false;
    };
  };

  users.users = {
    root = {
      openssh.authorizedKeys.keys = config.my.user.authorizedKeys;
      hashedPasswordFile = lib.mkForce null;
      hashedPassword = lib.mkIf (tempPasswordHash != null) (lib.mkForce tempPasswordHash);
    };
    ${username} = {
      hashedPasswordFile = lib.mkForce null;
      hashedPassword = lib.mkIf (tempPasswordHash != null) (lib.mkForce tempPasswordHash);
    };
  };
}
