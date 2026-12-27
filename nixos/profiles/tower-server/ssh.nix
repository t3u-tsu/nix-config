{ config, ... }:

{
  services.openssh = {
    enable = true;
    settings = {
      PermitRootLogin = "no";
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      AllowUsers = [ config.my.user.name ];
      MaxAuthTries = 3;
      LoginGraceTime = 30;
      ClientAliveInterval = 60;
      ClientAliveCountMax = 3;
      AllowAgentForwarding = false;
      AllowTcpForwarding = false;
      PermitTunnel = false;
    };
  };
}
