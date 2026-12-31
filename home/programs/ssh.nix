{ osConfig, ... }:

{
  programs.ssh = {
    enable = true;
    enableDefaultConfig = false;

    settings = {
      "torii-chan" = {
        HostName = "torii-chan.internal";
        User = osConfig.my.user.name;
      };
      "torii-chan-sbc" = {
        HostName = "torii-chan-sbc.internal";
        User = osConfig.my.user.name;
      };
      "torii-chan-gcp" = {
        HostName = "torii-chan-gcp.internal";
        User = osConfig.my.user.name;
      };
      "sando-kun" = {
        HostName = "sando-kun.internal";
        User = osConfig.my.user.name;
      };
      "kagutsuchi-sama" = {
        HostName = "kagutsuchi-sama.internal";
        User = osConfig.my.user.name;
      };
      "shosoin-tan" = {
        HostName = "shosoin-tan.internal";
        User = osConfig.my.user.name;
      };
      "torii-chan torii-chan-sbc torii-chan-gcp sando-kun kagutsuchi-sama shosoin-tan *.internal 10.115.*" =
        {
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
