{
  config,
  lib,
  pkgs,
  inputs,
  ...
}:

let
  cfg = config.my.services.llama;
  llama-cpp = pkgs.llama-cpp.override { useCuda = cfg.enableCuda; };

  # Render one INI preset section, omitting unset keys so llama-server's
  # defaults (and the --fit auto memory allocation) stay in effect.
  presetSection =
    name: preset:
    let
      lines = lib.filter (l: l != null) [
        (if preset.ngl != null then "n-gpu-layers = ${toString preset.ngl}" else null)
        (if preset.ncmoe != null then "n-cpu-moe = ${toString preset.ncmoe}" else null)
        (if preset.ctxSize != null then "ctx-size = ${toString preset.ctxSize}" else null)
        (if preset.fitTarget != null then "fit-target = ${toString preset.fitTarget}" else null)
        (if preset.cacheTypeK != null then "cache-type-k = ${preset.cacheTypeK}" else null)
        (if preset.cacheTypeV != null then "cache-type-v = ${preset.cacheTypeV}" else null)
        (if preset.moeCacheMib != null then "moe-cache-mib = ${toString preset.moeCacheMib}" else null)
        (
          if preset.moeCacheCpuShare != null then
            "moe-cache-cpu-share = ${toString preset.moeCacheCpuShare}"
          else
            null
        )
      ];
    in
    ''
      [${name}]
      ${lib.concatStringsSep "\n" lines}
    '';

  presetsIni = pkgs.writeText "llama-models.ini" (
    lib.concatStringsSep "\n" (lib.mapAttrsToList presetSection cfg.presets)
  );
in
{
  options.my.services.llama = {
    enable = lib.mkEnableOption "llama.cpp inference server";

    enableCuda = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Build llama.cpp with the CUDA backend.";
    };

    modelsDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/llama/models";
      description = "Directory containing GGUF model files to serve.";
    };

    modelsMax = lib.mkOption {
      type = lib.types.ints.unsigned;
      default = 1;
      description = "Maximum number of models to load simultaneously.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8080;
      description = "HTTP API port.";
    };

    host = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Address to bind.";
    };

    threads = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "CPU thread count (null = let llama.cpp pick automatically).";
    };

    threadsBatch = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "CPU thread count for batch/prompt processing (null = let llama.cpp pick automatically).";
    };

    cacheRam = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.unsigned;
      default = null;
      description = "Prompt cache RAM budget in MiB (null = let llama.cpp use its default).";
    };

    presets = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            ngl = lib.mkOption {
              type = lib.types.nullOr (
                lib.types.oneOf [
                  lib.types.ints.unsigned
                  lib.types.str
                ]
              );
              default = null;
              description = "Layers to offload to the GPU, or 'all'. Leave null to let --fit decide automatically.";
            };
            ncmoe = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.unsigned;
              default = null;
              description = "Layers whose MoE experts stay on the CPU. Leave null to let --fit offload MoE automatically.";
            };
            ctxSize = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.unsigned;
              default = null;
              description = "Prompt context size. Leave null to use the model's native context with --fit reduction enabled; set 0 explicitly to forbid context reduction.";
            };
            fitTarget = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.unsigned;
              default = null;
              description = "Target free VRAM margin in MiB for --fit (null = omit from INI).";
            };
            cacheTypeK = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "KV cache data type for K (e.g. 'q8_0'; null = omit from INI).";
            };
            cacheTypeV = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "KV cache data type for V (e.g. 'q8_0'; null = omit from INI).";
            };
            moeCacheMib = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.unsigned;
              default = null;
              description = "MoE expert cache size in MiB (null = omit from INI).";
            };
            moeCacheCpuShare = lib.mkOption {
              type = lib.types.nullOr (lib.types.numbers.between 0.0 1.0);
              default = null;
              description = "Fraction of MoE expert cache kept on CPU between 0.0 and 1.0 (null = omit from INI).";
            };
          };
        }
      );
      default = { };
      description = "Per-model presets. Each key must match a GGUF file name in modelsDir without the .gguf extension.";
    };

    sleepIdleSeconds = lib.mkOption {
      type = lib.types.int;
      default = -1;
      description = "Idle seconds before unloading the model (-1 = disabled).";
    };
  };

  config = lib.mkIf cfg.enable {
    nixpkgs.overlays = [
      inputs.llama-cpp.overlays.default
      (_final: prev: {
        llama-cpp = prev.llama-cpp.overrideAttrs (
          _finalAttrs: prevAttrs: {
            webui = prevAttrs.webui.overrideAttrs (oldWebui: {
              # Nix store files are 0444; copyFileSync fails on the second pwa-assets pass without unlinking first.
              postPatch = (oldWebui.postPatch or "") + ''
                substituteInPlace scripts/brand-favicons.ts \
                  --replace-fail \
                    "import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';" \
                    "import { chmodSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';" \
                  --replace-warn \
                    "copyFileSync(require.resolve(specifier), resolve(outDir, fileName));" \
                    "rmSync(resolve(outDir, fileName), { force: true }); copyFileSync(require.resolve(specifier), resolve(outDir, fileName));"
              '';
              npmDeps = oldWebui.npmDeps.overrideAttrs (oldNpmDeps: {
                # importNpmLock links codeload tarballs verbatim instead of unpacking them.
                postInstall = (oldNpmDeps.postInstall or "") + ''
                  brand="$out/node_modules/llama-brand"
                  if [ ! -d "$brand" ] && [ -e "$brand" ]; then
                    tarball="$(readlink -f "$brand")"
                    rm "$brand"
                    mkdir -p "$brand"
                    tar -xzf "$tarball" --strip-components=1 -C "$brand"
                  fi
                '';
              });
            });
          }
        );
      })
    ];

    users.groups.llama = { };
    users.users.llama = {
      isSystemUser = true;
      group = "llama";
      home = "/var/lib/llama";
    };

    systemd.services.llama-server = {
      description = "llama.cpp inference server";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      serviceConfig = {
        User = "llama";
        Group = "llama";
        SupplementaryGroups = [
          "users"
          "video"
          "render"
        ];
        StateDirectory = "llama";
        ExecStart = lib.escapeShellArgs (
          [
            "${llama-cpp}/bin/llama-server"
            "--models-dir"
            cfg.modelsDir
            "--models-max"
            (toString cfg.modelsMax)
            "--host"
            cfg.host
            "--port"
            (toString cfg.port)
            "--sleep-idle-seconds"
            (toString cfg.sleepIdleSeconds)
          ]
          ++ lib.optionals (cfg.threads != null) [
            "--threads"
            (toString cfg.threads)
          ]
          ++ lib.optionals (cfg.threadsBatch != null) [
            "--threads-batch"
            (toString cfg.threadsBatch)
          ]
          ++ lib.optionals (cfg.cacheRam != null) [
            "--cache-ram"
            (toString cfg.cacheRam)
          ]
          ++ lib.optionals (cfg.presets != { }) [
            "--models-preset"
            "${presetsIni}"
          ]
        );
        Restart = "on-failure";
        NoNewPrivileges = true;
        CapabilityBoundingSet = [ "" ];
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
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
        UMask = "0077";
      };
    };
  };
}
