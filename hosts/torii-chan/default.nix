# Platform-neutral orchestrator for the shared torii-chan role
# (nixos/services/gateway). Platform wiring (./sbc.nix or ./gcp.nix) comes from
# the module imported per-variant in flake/hosts.nix.
_:

{
  my.services.emergencySsh.enable = true;
}
