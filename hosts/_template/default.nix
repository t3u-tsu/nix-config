{
  ...
}:

{
  imports = [
    ./hardware.nix
    ./services
    # Optional: nixos-hardware profile for the exact model, e.g.
    #   inputs.nixos-hardware.nixosModules.common-pc-ssd
  ];

  # The hostname selects hosts/<name>/default.nix, lib/fleet.nix (sshHostPubkey),
  # and secrets/rekeyed/hosts/<hostname>/, so keep them in sync.
  networking.hostName = "HOSTNAME";

  # Host-specific overrides. Evaluation order is profile -> hosts/<name> ->
  # extraModules (later wins, see docs/architecture/design-notes.md), so
  # mkForce/mkDefault work here.
  my = {
    # Enable role-specific functionality, e.g.
    #   services.minecraft.enable = true;
  };
}
