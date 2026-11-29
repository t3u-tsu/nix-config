# Scanning (`nixos/services/scanning/`)

USB SANE scanning with the Brother `brscan2` backend (DCP-750CN).

## Modules

| File | Description | Options / Notes |
| :--- | :--- | :--- |
| [default.nix](default.nix) | Enables SANE with the `brscan2` backend, links `/usr/local/Brother/sane` to the driver store path, and adds the `scanner` group. | `my.services.scanning.enable` |

The backend package in `pkgs/by-name/br/brscan2/` bundles Brother's 64-bit SANE libraries, the model table (`Brsane2.ini` includes the DCP-750CN USB ID `04f9:01be`), `etc/sane.d/dll.d/brother2.conf` for backend registration, and a udev rule marking Brother MFP scanner interfaces with `ENV{libsane_matched}` (picked up by systemd `70-uaccess.rules` and NixOS's scanner ACL rule). The udev rule passes `udevCheckHook` validation at build time.

## Limitations

- Network scanner registration (`brsaneconfig2 -a`) is unavailable: it writes `brsanenetdevice2.cfg` under the read-only store path. USB only.
- The udev rule's parent `usb_device` tag targets the DCP-750CN ID `04f9:01be` specifically; other Brother MFPs rely on the interface-class match only.
- The scan-key tool and the flatbed driver source package are not packaged.

## References

- Service module index: [nixos/services/README.md](../README.md)
- NixOS SANE module: <https://wiki.nixos.org/wiki/Scanners>
