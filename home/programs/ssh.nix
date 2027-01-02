{ osConfig, lib, ... }:

let
  fleet = import ../../lib/fleet.nix;
  remoteHosts = builtins.filter (h: fleet.hosts.${h}.profile != "desktop") fleet.hostNames;
in
{
  programs.ssh = {
    enable = true;
    enableDefaultConfig = false;

    settings = {
      "torii-chan" = {
        HostName = "torii-chan.internal";
        User = osConfig.my.user.name;
      };
    }
    // lib.listToAttrs (
      lib.concatMap (h: [
        {
          name = h;
          value = {
            HostName = "${h}.internal";
            User = osConfig.my.user.name;
          };
        }
        {
          name = "${h}-cf";
          value = {
            HostName = "${h}.099102.xyz";
          };
        }
      ]) remoteHosts
    )
    // {
      "torii-chan ${lib.concatStringsSep " " remoteHosts} *.internal 10.115.*" = {
        IdentityFile = "~/.ssh/id_ed25519";
        ServerAliveInterval = 60;
        ControlMaster = "auto";
        # %C hashes %l%h%p%r to stay under the 108-byte Unix socket path limit.
        ControlPath = "~/.ssh/cm-%C";
        ControlPersist = "10m";
      };
      # Disable multiplexing here so cloudflared ProxyCommand processes never linger.
      "*.099102.xyz *-cf" = {
        ProxyCommand = "cloudflared access ssh --hostname %h";
        User = osConfig.my.user.name;
        IdentityFile = "~/.ssh/id_ed25519";
        ControlMaster = "no";
        ControlPersist = "no";
      };
      "*" = {
        AddKeysToAgent = "4h";
      };
    };
  };
}
