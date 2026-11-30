# Scanning (`nixos/services/scanning/`)

USB and network SANE scanning with the Brother `brscan2` backend (DCP-750CN).

## Modules

| File | Description | Options / Notes |
| :--- | :--- | :--- |
| [default.nix](default.nix) | Enables SANE with the `brscan2` backend, links `/usr/local/Brother/sane` to the driver store path (or to a store directory generated with `brsanenetdevice2.cfg` from `netDevices`), and adds the `scanner` group. | `my.services.scanning.enable`, `my.services.scanning.netDevices` |

The backend package in `pkgs/by-name/br/brscan2/` bundles Brother's 64-bit SANE libraries, the model tables (`Brsane2.ini` and `models2/*.ini`, including the DCP-750CN USB ID `04f9:01be`), `etc/sane.d/dll.d/brother2.conf` for backend registration, and udev rules marking every supported `brscan2` parent `usb_device` (including the DCP-750CN's `04f9:01be`) with `ENV{libsane_matched}` (picked up by systemd `70-uaccess.rules` and NixOS's scanner ACL rule). The udev rules pass `udevCheckHook` validation at build time.

## Network Scanners

`my.services.scanning.netDevices` registers network scanners declaratively. The module resolves each `model` against `Brsane2.ini` and `models2/*.ini` (build fails when the model is unknown) and writes the `brsanenetdevice2.cfg` entries Brother's `brsaneconfig2 -a` would produce. Each device sets exactly one of `ip` or `nodename`.

```nix
my.services.scanning.netDevices = {
  DCP750CN = {
    model = "DCP-750CN";
    ip = "192.168.42.117";
  };
  # Or resolve by hostname instead of a fixed address:
  # DCP750CN.model = "DCP-750CN";
  # DCP750CN.nodename = "scanner.example.org";
};
```

## Limitations

- Runtime `brsaneconfig2 -a` cannot register network scanners because it writes `brsanenetdevice2.cfg` under the read-only store path; use `my.services.scanning.netDevices`, which generates the file at build time instead.
- The scan-key tool and the flatbed driver source package are not packaged.

## References

- Service module index: [nixos/services/README.md](../README.md)
- NixOS SANE module: <https://wiki.nixos.org/wiki/Scanners>
