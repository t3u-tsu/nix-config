_:

{
  # Disable SSH on all public/LAN interfaces and only allow it via the Nebula
  # mesh (nebula0). In-tunnel SSH (22, admin / backup-client groups) is governed
  # by the Nebula firewall (each host's nebula extraInbound).
  services.openssh.openFirewall = false;
}
