{ osConfig, ... }:

{
  programs.ssh = {
    enable = true;
    enableDefaultConfig = false;

    settings = {
      "torii-chan" = {
        HostName = "10.0.0.1";
        User = osConfig.my.user.name;
      };
      "sando-kun" = {
        HostName = "10.0.0.2";
        User = osConfig.my.user.name;
      };
      "kagutsuchi-sama" = {
        HostName = "10.0.0.3";
        User = osConfig.my.user.name;
      };
      "shosoin-tan" = {
        HostName = "10.0.0.4";
        User = osConfig.my.user.name;
      };
      "torii-chan sando-kun kagutsuchi-sama shosoin-tan 10.0.0.*" = {
        IdentityFile = "~/.ssh/id_ed25519";
        ServerAliveInterval = 60;
      };
      "torii-chan-sbc-cf" = {
        HostName = "torii-chan-sbc.099102.xyz";
      };
      "torii-chan-gcp-cf" = {
        HostName = "torii-chan-gcp.099102.xyz";
      };
      "sando-kun-cf" = {
        HostName = "sando-kun.099102.xyz";
      };
      "kagutsuchi-sama-cf" = {
        HostName = "kagutsuchi-sama.099102.xyz";
      };
      "shosoin-tan-cf" = {
        HostName = "shosoin-tan.099102.xyz";
      };
      "*.099102.xyz *-cf" = {
        ProxyCommand = "cloudflared access ssh --hostname %h";
        User = osConfig.my.user.name;
        IdentityFile = "~/.ssh/id_ed25519";
      };
    };
  };
}
