{ lib, ... }:

{
  options.my.home.desktop.dev-tools.ai-tools = {
    enable = lib.mkEnableOption "AI development tools";
  };

  imports = [
    ./pi.nix
    ./deepseek-harness.nix
    ./antigravity.nix
    ./skills.nix
  ];
}
