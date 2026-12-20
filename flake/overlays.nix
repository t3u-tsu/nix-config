{ inputs, lib, ... }:
{
  flake.overlays.default = lib.composeManyExtensions [
    # ffado / libcamera / roc-toolkit are broken on 32-bit, so disable them there.
    (final: prev: {
      pkgsi686Linux = prev.pkgsi686Linux // {
        pipewire = prev.pkgsi686Linux.pipewire.override {
          ffadoSupport = false;
          ffado = null;
          libcamera = prev.pkgsi686Linux.libcamera.overrideAttrs (old: {
            meta = (old.meta or { }) // {
              platforms = [ ];
            };
          });
          rocSupport = false;
          roc-toolkit = null;
        };
      };
    })

    (final: prev: {
      cups-brother-dcp750cn = final.callPackage ../pkgs/by-name/cu/cups-brother-dcp750cn/package.nix { };
      brscan2 = final.callPackage ../pkgs/by-name/br/brscan2/package.nix { };
      intuos3-pad-remap = final.callPackage ../pkgs/by-name/in/intuos3-pad-remap/package.nix { };
      niri-tablet-output = final.callPackage ../pkgs/by-name/ni/niri-tablet-output/package.nix { };
      torii-agent = final.callPackage ../pkgs/by-name/to/torii-agent/package.nix { };

      unstable = import inputs.nixpkgs-unstable {
        inherit (prev.stdenv.hostPlatform) system;
        config = {
          allowUnfree = true;
          # Required by unstable.zotero (embeds prebuilt Firefox ESR 140 runtime).
          permittedInsecurePackages = [
            "firefox-esr-140-bin-unwrapped-140.17.0esr"
          ];
        };
      };

      oils-for-unix = final.unstable.oils-for-unix;
      # Track unstable so desktop IPC stays compatible with the auto-updating browser extension.
      bitwarden-desktop = final.unstable.bitwarden-desktop;
      # Avoid building firefox-esr-140 from source on stable.
      zotero = final.unstable.zotero;

      tree-sitter-grammars = prev.tree-sitter-grammars // {
        tree-sitter-julia =
          let
            localPatch = ../home/desktop/dev-tools/neovim/patches/tree-sitter-julia-juxtaposition.patch;
          in
          if builtins.pathExists localPatch then
            prev.tree-sitter-grammars.tree-sitter-julia.overrideAttrs (old: {
              nativeBuildInputs = (old.nativeBuildInputs or [ ]) ++ [
                prev.tree-sitter
                prev.nodejs
              ];
              patches = (old.patches or [ ]) ++ [ localPatch ];
              preBuild = (old.preBuild or "") + ''
                tree-sitter generate
              '';
            })
          else
            prev.tree-sitter-grammars.tree-sitter-julia;
      };

      ubootOrangePiZero3 = prev.buildUBoot {
        version = "2024.01";
        defconfig = "orangepi_zero3_defconfig";
        extraMeta.platforms = [ "aarch64-linux" ];
        env.BL31 = "${prev.armTrustedFirmwareAllwinnerH616}/bl31.bin";
        filesToInstall = [ "u-boot-sunxi-with-spl.bin" ];
        src = prev.fetchFromGitHub {
          owner = "u-boot";
          repo = "u-boot";
          rev = "v2024.01";
          sha256 = "sha256-0Da7Czy9cpQ+D5EICc3/QSZhAdCBsmeMvBgykYhAQFw=";
        };
      };
    })

    (
      _final: prev:
      let
        ysh = prev.oils-for-unix.ysh;
        interpreter = lib.getExe ysh;
        check = "${interpreter} -n > /dev/null";
        writeYsh =
          name: argsOrScript:
          if lib.isAttrs argsOrScript && !lib.isDerivation argsOrScript then
            prev.writers.makeScriptWriter ({ inherit interpreter check; } // argsOrScript) name
          else
            prev.writers.makeScriptWriter { inherit interpreter check; } name argsOrScript;
        writeYshBin = name: writeYsh "/bin/${name}";
        toYshString =
          s:
          "u'${
            lib.replaceStrings
              [
                "\\"
                "'"
                "\n"
                "\r"
                "\t"
              ]
              [
                "\\\\"
                "\\'"
                "\\n"
                "\\r"
                "\\t"
              ]
              (toString s)
          }'";
      in
      {
        writers = prev.writers // {
          inherit writeYsh writeYshBin;
        };

        inherit writeYsh writeYshBin toYshString;

        writeYshApplication =
          {
            name,
            text,
            runtimeInputs ? [ ],
            checkPhase ? null,
            meta ? { },
            passthru ? { },
            derivationArgs ? { },
          }:
          prev.writeTextFile {
            inherit
              name
              passthru
              derivationArgs
              ;
            meta = {
              mainProgram = name;
            }
            // meta;
            executable = true;
            destination = "/bin/${name}";
            allowSubstitutes = true;
            preferLocalBuild = false;
            text = ''
              #!${interpreter}
            ''
            + lib.optionalString (runtimeInputs != [ ]) ''
              setglobal ENV.PATH = "${lib.makeBinPath runtimeInputs}" ++ (":" ++ get(ENV, 'PATH', "") if (get(ENV, 'PATH', "") !== "") else "")
            ''
            + text;
            checkPhase = if checkPhase == null then "${interpreter} -n \"$target\" > /dev/null" else checkPhase;
          };
      }
    )
  ];
}
