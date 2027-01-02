{
  config,
  lib,
  ...
}:

{
  imports = [
    ../../services/desktop
    ../../services/scanning
    ../../virtualisation
  ];

  config = {
    nixpkgs.overlays = [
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
        tree-sitter-grammars = prev.tree-sitter-grammars // {
          tree-sitter-julia = prev.tree-sitter-grammars.tree-sitter-julia.overrideAttrs (old: {
            nativeBuildInputs = (old.nativeBuildInputs or [ ]) ++ [
              prev.tree-sitter
              prev.nodejs
            ];
            patches = (old.patches or [ ]) ++ [ ../../../flake/patches/tree-sitter-julia-juxtaposition.patch ];
            preBuild = (old.preBuild or "") + ''
              tree-sitter generate
            '';
          });
        };
      })
    ];

    my = {
      services.desktop.enable = lib.mkDefault true;
      hardware.pc-tools.enable = lib.mkDefault true;
      dev-tools.enable = lib.mkDefault true;
      privateConfig.allowUnprivilegedRead = lib.mkDefault true;
      # Required by zotero (embeds prebuilt Firefox ESR 140 runtime).
      nixpkgs.permittedInsecurePackageNames = [ "firefox-esr-140-bin-unwrapped" ];
    };

    nix.settings = {
      extra-substituters = [
        "https://nix-community.cachix.org?priority=41"
        "https://cache.numtide.com?priority=42"
        "https://ezkea.cachix.org?priority=45"
        "https://wvhulle.cachix.org?priority=46"
        "https://noctalia.cachix.org?priority=50"
      ];

      extra-trusted-public-keys = [
        "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
        "niks3.numtide.com-1:DTx8wZduET09hRmMtKdQDxNNthLQETkc/yaX7M4qK0g="
        "ezkea.cachix.org-1:ioBmUbJTZIKsHmWWXPe1FSFbeVe+afhfgqgTSNd34eI="
        "wvhulle.cachix.org-1:heXx8DZMiRsKUx6l1TxNoF+Nmtmz66QEdsonQzc1ir0="
        "noctalia.cachix.org-1:pCOR47nnMEo5thcxNDtzWpOxNFQsBRglJzxWPp3dkU4="
      ];
    };

    home-manager.users.${config.my.user.name} = {
      imports = [
        ../../../home/desktop
      ];

      my.home.desktop.enable = lib.mkDefault true;
    };
  };
}
