# Platform-neutral orchestrator for the shared torii-chan role
# (nixos/services/gateway). Platform wiring (boot loader, WAN network) comes
# from the module imported per-variant in flake/hosts.nix.
_:

{
  age.rekey.hostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIODzxyWE9uLqb2HNTmzvVUgo0s4GCMewp/XjloXXU469";

  my.services.emergencySsh.enable = true;
}
