{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.home.desktop.niri;
  palette = import ../../../lib/palette.nix;

  niriOutputFlash =
    pkgs.runCommand "niri-output-flash"
      {
        nativeBuildInputs = [
          pkgs.stdenv.cc
          pkgs.pkg-config
          pkgs.wayland-scanner
        ];
        buildInputs = [
          pkgs.wayland
        ];
      }
      ''
        xdg_xml=${pkgs.wayland-protocols}/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml
        layer_xml=${pkgs.wlr-protocols}/share/wlr-protocols/unstable/wlr-layer-shell-unstable-v1.xml

        wayland-scanner client-header "$xdg_xml" xdg-shell-client-protocol.h
        wayland-scanner private-code "$xdg_xml" xdg-shell-protocol.c
        wayland-scanner client-header "$layer_xml" wlr-layer-shell-unstable-v1-client-protocol.h
        wayland-scanner private-code "$layer_xml" wlr-layer-shell-unstable-v1-protocol.c

        mkdir -p "$out/bin"
        cc -std=c11 -O2 -Wall -Wextra -Werror \
          -I. \
          ${./output-flash.c} \
          xdg-shell-protocol.c \
          wlr-layer-shell-unstable-v1-protocol.c \
          $(pkg-config --cflags --libs wayland-client) \
          -o "$out/bin/niri-output-flash"
      '';

  niriTabletOutput = pkgs.writeYshApplication {
    name = "niri-tablet-output";
    runtimeInputs = [
      pkgs.coreutils
      niriOutputFlash
    ];
    text =
      builtins.replaceStrings
        [
          "'@default-output@'"
          "'@flash-color@'"
        ]
        [
          (pkgs.toYshString (lib.optionalString (cfg.defaultTabletOutput != null) cfg.defaultTabletOutput))
          (pkgs.toYshString palette.primary)
        ]
        (builtins.readFile ./tablet-output.ysh);
  };
in
{
  options.my.home.desktop.niri = {
    defaultTabletOutput = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Default output name for pen tablet mapping; null follows the focused output.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [ niriTabletOutput ];
  };
}
