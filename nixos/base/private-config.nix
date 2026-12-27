{ config, lib, ... }:
let
  cfg = config.my.privateConfig;
in
{
  options.my.privateConfig.allowUnprivilegedRead = lib.mkOption {
    type = lib.types.bool;
    default = false;
    description = "Allow users group read access (0440) to the private-config deploy key for unprivileged flake evaluation.";
  };

  config = {
    # Root fetches private flake inputs during `sudo nixos-rebuild`; the SSH
    # alias keeps this read-only deploy key isolated from other GitHub traffic.
    age.secrets.deploy_key = {
      rekeyFile = ../../secrets/master/common/deploy_key.age;
      owner = "root";
      group = if cfg.allowUnprivilegedRead then "users" else "root";
      mode = if cfg.allowUnprivilegedRead then "0440" else "0400";
    };

    programs.ssh = {
      knownHosts."github.com".publicKey =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

      extraConfig = ''
        Host github-nix-config-private
          HostName github.com
          User git
          IdentityFile ${config.age.secrets.deploy_key.path}
          IdentitiesOnly yes
      '';
    };
  };
}
