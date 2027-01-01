{
  config,
  lib,
  osConfig ? { },
  pkgs,
  ...
}:

let
  cfg = config.my.home.desktop.gaming;
  nvidiaOffload = lib.attrByPath [
    "my"
    "services"
    "desktop"
    "gaming"
    "nvidiaOffload"
    "enable"
  ] false osConfig;
in
{
  options.my.home.desktop.gaming = {
    enable = lib.mkEnableOption "Gaming tools and optimizations";
  };

  config = lib.mkIf cfg.enable {
    home.packages = [
      pkgs.mangohud
      pkgs.protonup-qt
      pkgs.heroic
      pkgs.prismlauncher
      pkgs.steam-run
      pkgs.gamescope
    ];

    # Steam offload is handled by the NixOS gaming module's package override;
    # Prism and Heroic need their stock entries overridden so they launch via
    # `nvidia-offload`.
    xdg.desktopEntries = lib.mkIf nvidiaOffload {
      # Keeps the stock MimeType/StartupWMClass so modpack file associations
      # and window matching keep working.
      "org.prismlauncher.PrismLauncher" = {
        name = "Prism Launcher";
        comment = "Discover, manage, and play Minecraft instances";
        exec = "nvidia-offload prismlauncher %U";
        icon = "org.prismlauncher.PrismLauncher";
        terminal = false;
        categories = [
          "Game"
          "ActionGame"
          "AdventureGame"
          "Simulation"
          "PackageManager"
        ];
        mimeType = [
          "application/zip"
          "application/x-modrinth-modpack+zip"
          "x-scheme-handler/curseforge"
          "x-scheme-handler/prismlauncher"
        ];
        settings = {
          Version = "1.0";
          StartupNotify = "true";
          StartupWMClass = "PrismLauncher";
          Keywords = "game;minecraft;mc;";
        };
      };

      # Same override, so Wine/Proton titles inherit the offload environment.
      "com.heroicgameslauncher.hgl" = {
        name = "Heroic Games Launcher";
        comment = "An Open Source Launcher for GOG, Epic Games and Amazon Games";
        exec = "nvidia-offload heroic %u";
        icon = "com.heroicgameslauncher.hgl";
        terminal = false;
        categories = [ "Game" ];
        mimeType = [ "x-scheme-handler/heroic" ];
        settings = {
          SingleMainWindow = "true";
          StartupWMClass = "heroic";
        };
      };
    };

    home.shellAliases = lib.mkIf nvidiaOffload {
      prismlauncher-nvidia = "nvidia-offload prismlauncher";
      heroic-nvidia = "nvidia-offload heroic";
    };
  };
}
