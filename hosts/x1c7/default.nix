{
  config,
  pkgs,
  lib,
  inputs,
  ...
}:

{
  imports = [
    ./hardware.nix
    ./services
    # Brings in services.throttled and TLP (configured in services/power.nix).
    inputs.nixos-hardware.nixosModules.lenovo-thinkpad-x1-7th-gen
  ];

  boot = {
    kernelPackages = pkgs.linuxPackages_xanmod;

    loader.grub = {
      enable = true;
      efiSupport = true;
      device = "nodev";
      useOSProber = true;
    };
    loader.efi.canTouchEfiVariables = true;
  };

  networking.hostName = "x1c7";

  # Elan TrackPoint does not expose Synaptics serio attributes; disable the
  # dead udev rules enabled by nixos-hardware's thinkpad module.
  hardware.trackpoint.enable = false;

  # Power and thermal management lives in services/power.nix.
  services = {
    # i915 takes ~2.4s in initrd: starting kmscon earlier hits ENODEV on
    # simpledrm teardown, while waiting for i915 races with switch-root.
    bootvine.phases = {
      initrdModuleLoading.terminal = "virtual-terminal";
      initrdStartup.terminal = "virtual-terminal";
    };

    logind.settings.Login.HandleLidSwitchExternalPower = "lock";

    fprintd = {
      enable = true;
      enablePam = false;
    };
    fwupd.enable = true;

    udev.extraRules = ''
      # Keep Synaptics fingerprint reader awake; force power/persist=0 so libfprint handles unplug/replug cleanly.
      ACTION=="add|change", SUBSYSTEM=="usb", ATTR{idVendor}=="06cb", ATTR{idProduct}=="00bd", ATTR{power/control}="on", ATTR{power/persist}="0"
    '';
  };

  systemd.services = {
    fprintd.serviceConfig = {
      # Wait for USB re-enumeration on resume before D-Bus activation probes devices.
      ExecStartPre = "${config.systemd.package}/bin/udevadm settle --timeout=5";
      # Bound fprint_device_release()'s nested main loop if a stale USB handle hangs on stop.
      TimeoutStopSec = "5s";
    };

    # Stop fprintd before sleep so active lock-screen claims do not cross USB re-enumeration.
    fprintd-pre-sleep = {
      description = "Stop fprintd before sleep";
      before = [ "sleep.target" ];
      wantedBy = [ "sleep.target" ];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${config.systemd.package}/bin/systemctl stop fprintd.service";
      };
    };
  };

  # Used by systemd-creds for oo7 keyring auto-unlock, and ahead of a
  # possible LUKS migration.
  security.tpm2.enable = true;

  # Place pam_fprintd ahead of pam_unix (default order) with up to 3 tries
  # and a 5s timeout, falling back to password on failure or expiration.
  security.pam.services = lib.genAttrs [ "polkit-1" "sudo" ] (_name: {
    fprintAuth = true;
    rules.auth.fprintd.settings = {
      max-tries = 3;
      timeout = 5;
    };
  });

  my.services = {
    printing = {
      enable = true;
      deviceUri = "socket://192.168.42.60:9100";
      ppdOptions = {
        PageSize = "A4";
        BRMonoColor = "BrMono";
        Resolution = "Fine";
      };
    };
    scanning = {
      enable = true;
      netDevices.DCP750CN = {
        model = "DCP-750CN";
        ip = "192.168.42.60";
      };
    };

    desktop = {
      greetd = {
        greeterOutput.name = "eDP-1";
        greeterWallpaper = "${
          config.users.users.${config.my.user.name}.home
        }/Pictures/wallpapers/PTITSA/144133008_p0.jpg";
      };
      bluetooth.experimental = true;
    };
  };

  home-manager.users.${config.my.user.name} = {
    # Home-manager secrets are decrypted with the user's ~/.ssh/id_ed25519,
    # so agenix needs that public key, not the host key.
    age.rekey.hostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcgVKvJVkA7KBmdO7ogwb5v9f1qUGOCiKu1CHpOLjYU";
    my.home.desktop = {
      niri.defaultTabletOutput = "eDP-1";
      noctalia.wallpaperPreset = "minimal";
      idle = {
        lockTimeout = 300;
        screenOffTimeout = 420;
        suspendTimeout = 900;
      };

      media.enable = true;
      creative.enable = true;
      printing.enable = true;
      dev-tools = {
        ai-tools.enable = true;
        hardware.enable = true;
        julia.enable = true;
      };
    };
  };
}
