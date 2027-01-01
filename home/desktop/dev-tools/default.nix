{
  config,
  lib,
  ...
}:

let
  cfg = config.my.home.desktop.dev-tools;
in
{
  options.my.home.desktop.dev-tools = {
    enable = lib.mkEnableOption "Development tools category";
  };

  imports = [
    ./neovim
    ./git-tools.nix
    ./nix.nix
    ./ai-tools
    ./hardware.nix
    ./ghostty.nix
    ./julia.nix
    ./unity.nix
  ];

  config = lib.mkIf cfg.enable {
    my.home.desktop.dev-tools = {
      neovim.enable = lib.mkDefault true;
      git-tools.enable = lib.mkDefault true;
      ghostty.enable = lib.mkDefault true;
      nix.enable = lib.mkDefault true;
      ai-tools.enable = lib.mkDefault config.my.home.desktop.full.enable;
      hardware.enable = lib.mkDefault config.my.home.desktop.full.enable;
      unity.enable = lib.mkDefault config.my.home.desktop.full.enable;
    };
  };
}
