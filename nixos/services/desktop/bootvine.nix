{
  config,
  inputs,
  lib,
  ...
}:

let
  cfg = config.my.services.desktop.bootvine;
  palette = import ../../../lib/palette.nix;

  rgb =
    hex:
    lib.concatMapStringsSep "," toString (
      map (i: lib.fromHexString (lib.substring (1 + i * 2) 2 hex)) [
        0
        1
        2
      ]
    );
in
{
  imports = [ inputs.bootvine.nixosModules.default ];

  options.my.services.desktop.bootvine = {
    enable = lib.mkEnableOption "bootvine live systemd boot tree on kmscon";
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = config.my.services.desktop.fonts.enable;
        message = "my.services.desktop.bootvine requires my.services.desktop.fonts.enable for JetBrainsMono Nerd Font Mono.";
      }
    ];

    # Suppress non-error kernel messages before bootvine claims the console.
    boot.consoleLogLevel = 3;

    services.bootvine = {
      enable = true;
      kmscon.enable = true;
      # Start kmscon in stage 2 to avoid a race with initrd switch-root and keep initrd smaller.
      phases = {
        initrdModuleLoading.terminal = "virtual-terminal";
        initrdStartup.terminal = "virtual-terminal";
      };
    };

    services.kmscon.config = {
      font-name = "JetBrainsMono Nerd Font Mono";
      palette = "custom";
      palette-black = rgb palette.bg;
      palette-red = rgb palette.err;
      palette-green = rgb palette.secondary;
      palette-yellow = rgb palette.primary;
      palette-blue = rgb palette.link;
      palette-magenta = rgb palette.tertiary;
      palette-cyan = rgb palette.secondary;
      palette-light-grey = rgb palette.fg2;
      palette-dark-grey = rgb palette.dim;
      palette-light-red = rgb palette.err;
      palette-light-green = rgb palette.secondary;
      palette-light-yellow = rgb palette.primary;
      palette-light-blue = rgb palette.link;
      palette-light-magenta = rgb palette.tertiary;
      palette-light-cyan = rgb palette.secondary;
      palette-white = rgb palette.fg;
      palette-foreground = rgb palette.fg;
      palette-background = rgb palette.bg;
    };
  };
}
