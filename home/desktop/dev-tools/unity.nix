{
  config,
  lib,
  pkgs,
  ...
}:

let
  minimizeToTray = pkgs.writeYshApplication {
    name = "unity-minimize-to-tray";
    runtimeInputs = [ pkgs.coreutils ];
    text = builtins.readFile ./unity-minimize-to-tray.ysh;
  };
in
{
  options.my.home.desktop.dev-tools.unity.enable = lib.mkEnableOption "Unity Hub and Unity Editor";

  config = lib.mkIf config.my.home.desktop.dev-tools.unity.enable {
    home.packages = [ pkgs.unstable.unityhub ];

    home.activation.ensureMinimizeToTray = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      ${lib.getExe minimizeToTray} false
    '';
  };
}
