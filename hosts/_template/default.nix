{
  ...
}:

{
  imports = [
    ./hardware.nix
    # Optional: nixos-hardware profile for the exact model, e.g.
    #   inputs.nixos-hardware.nixosModules.common-pc-ssd
  ];

  # Host-specific overrides. Evaluation order is profile -> hosts/<name> ->
  # extraModules (later wins, see docs/architecture/design-notes.md), so
  # mkForce/mkDefault work here.
  my = {
    # Enable role-specific functionality, e.g.
    #   services.minecraft.enable = true;
  };
}
