{
  config,
  pkgs,
  lib,
  inputs,
  ...
}:

let
  cfg = config.my.services.minecraft-discord-bridge;
  format = pkgs.formats.toml { };
  configFile = format.generate "bridge-config.toml" cfg.settings;

  bridgePkg = inputs.minecraft-discord-bridge.packages.${pkgs.stdenv.hostPlatform.system}.default;

  whitelistDirs = lib.unique (
    lib.concatMap (
      server:
      lib.optional (
        server ? whitelist_path && server.whitelist_path != ""
      ) "-${builtins.dirOf server.whitelist_path}"
    ) (lib.attrValues (cfg.settings.servers or { }))
  );

  # Read at start so the secret values never enter the world-readable Nix store.
  secretEnv = lib.optionalString (cfg.environmentSecretFiles != { }) (
    "var _val = ''\nvar _secret_file = ''\n"
    + lib.concatStringsSep "\n" (
      lib.mapAttrsToList (name: file: ''
        setvar _secret_file = ${pkgs.toYshString file}
        read --all (&_val) < $_secret_file
        setglobal ENV[${pkgs.toYshString name}] = _val.trimEnd(/ u'\n'+ /)'') cfg.environmentSecretFiles
    )
  );

  launcher = pkgs.writeYshApplication {
    name = "minecraft-discord-bridge-start";
    text = ''
      ${secretEnv}
      const BRIDGE_BIN = ${pkgs.toYshString "${bridgePkg}/bin/minecraft-discord-bridge"}
      const CONFIG_FILE = ${pkgs.toYshString configFile}
      exec $BRIDGE_BIN -c $CONFIG_FILE
    '';
  };
in
{
  options.my.services.minecraft-discord-bridge = {
    enable = lib.mkEnableOption "Minecraft Discord Bridge";

    settings = lib.mkOption {
      inherit (format) type;
      default = { };
      description = "Configuration for the bridge (TOML format)";
    };

    environmentFiles = lib.mkOption {
      type = lib.types.listOf lib.types.path;
      default = [ ];
      description = "Files containing environment variables (secrets)";
    };

    environmentSecretFiles = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Environment variables whose values are read from the given files when the
        bridge starts, for secrets that are not already in systemd EnvironmentFile format.
      '';
      example = lib.literalExpression ''
        { RCON_PASS_my-server = "/var/lib/minecraft/secrets/my-server-rcon.secret"; }
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.services.minecraft-discord-bridge = {
      description = "Minecraft Discord Bridge";
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];

      serviceConfig = {
        ExecStart = lib.getExe launcher;
        Restart = "always";
        RestartSec = 10;
        EnvironmentFile = cfg.environmentFiles;
        StateDirectory = "minecraft-discord-bridge";
        RuntimeDirectory = "minecraft-discord-bridge";
        ReadWritePaths = whitelistDirs;
        User = "minecraft";
        Group = "minecraft";
        UMask = "0027";
        NoNewPrivileges = true;
        CapabilityBoundingSet = [ "" ];
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectClock = true;
        ProtectHostname = true;
        ProtectKernelLogs = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectControlGroups = true;
        ProtectProc = "invisible";
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
        SystemCallArchitectures = "native";
      };
    };
  };
}
