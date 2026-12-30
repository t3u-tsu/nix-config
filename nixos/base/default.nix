{ ... }:
{
  imports = [
    ./identity.nix
    ./user.nix
    ./nix.nix
    ./private-config.nix
    ./time.nix
    ./i18n.nix
    ./hardening.nix
  ];

  nixpkgs.config.allowUnfree = true;
  system.stateVersion = "26.05";

  # Silence the nixpkgs warning that this option's default changes in 26.11.
  boot.zfs.forceImportRoot = false;

  # Define XDG base directories system-wide without trailing slashes.
  xdg.directories = {
    enable = true;
    cache-home = "$HOME/.cache";
    config-home = "$HOME/.config";
    data-home = "$HOME/.local/share";
    state-home = "$HOME/.local/state";
  };
}
