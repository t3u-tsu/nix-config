{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.home.desktop.xdg;
in
{
  options.my.home.desktop.xdg = {
    enable = lib.mkEnableOption "XDG associations and desktop integration";
  };

  config = lib.mkIf cfg.enable {
    xdg = {
      userDirs = {
        enable = true;
        createDirectories = true;
      };

      configFile = {
        "handlr/handlr.toml" = {
          force = true;
          text = ''
            expand_wildcards = true
          '';
        };

        # FreeDesktop Default Terminal Execution Specification
        "xdg-terminals.list".text = ''
          com.mitchellh.ghostty.desktop
        '';
      };
    };

    home.packages = [
      pkgs.handlr-regex
      pkgs.xdg-terminal-exec
    ];

    # Zen no longer sets xdg.mimeApps (inactive when xdg.mimeApps.enable is
    # false and conflicts with handlr), so browser HTTP/HTML handlers are
    # declared here with handlr while Zen sets $BROWSER.
    home.activation.setDefaultHandlers = config.lib.dag.entryAfter [ "linkGeneration" ] ''
      HANDLR="${pkgs.handlr-regex}/bin/handlr"

      # Wildcards must precede specific MIME types so they are not overwritten.
      run $HANDLR set 'text/*' nvim.desktop
      run $HANDLR set 'image/*' swayimg.desktop

      run $HANDLR set inode/directory thunar.desktop

      run $HANDLR set application/pdf sioyek.desktop

      run $HANDLR set text/markdown marktext.desktop

      run $HANDLR set x-scheme-handler/http zen-beta.desktop
      run $HANDLR set x-scheme-handler/https zen-beta.desktop
      run $HANDLR set x-scheme-handler/about zen-beta.desktop
      run $HANDLR set x-scheme-handler/unknown zen-beta.desktop
      run $HANDLR set text/html zen-beta.desktop

      run $HANDLR set text/plain nvim.desktop
      run $HANDLR set application/json nvim.desktop

      run $HANDLR set application/vnd.openxmlformats-officedocument.spreadsheetml.sheet calc.desktop
      run $HANDLR set application/vnd.ms-excel calc.desktop
      run $HANDLR set text/csv calc.desktop
      run $HANDLR set application/vnd.openxmlformats-officedocument.wordprocessingml.document writer.desktop
      run $HANDLR set application/vnd.ms-word writer.desktop
      run $HANDLR set application/vnd.openxmlformats-officedocument.presentationml.presentation impress.desktop
      run $HANDLR set application/vnd.ms-powerpoint impress.desktop

      ${lib.optionalString config.my.home.desktop.dev-tools.unity.enable ''
        run $HANDLR set x-scheme-handler/unityhub unityhub.desktop
        run $HANDLR set x-scheme-handler/com.unity3d.kharma unityhub.desktop
      ''}
    '';
  };
}
