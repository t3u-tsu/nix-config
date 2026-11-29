# Printing (`nixos/services/printing/`)

USB printing via CUPS with the Brother DCP-750CN proprietary driver.

## Modules

| File | Description | Options / Notes |
| :--- | :--- | :--- |
| [default.nix](default.nix) | CUPS server, the `brother-dcp750cn` driver, and a declarative `DCP-750CN` queue. | `my.services.printing.enable` |

The driver package in `pkgs/by-name/br/brother-dcp750cn/` bundles the i386 LPR filter, the PPD, and the CUPS filter built from Brother's driver debs, with `brcupsconfpt1` compiled from Brother's GPL source. The shell wrappers are GPLv2+, the binaries fall under the Brother driver EULA (which grants redistribution rights), so `meta.license` is `gpl2Plus` + `unfreeRedistributable`.

## Limitations

- Per-job print options that the proprietary `brprintconf` tool persists (media type, color matching) fall back to the defaults in `brdcp750cnrc` (patched to A4) because `/usr/local/Brother` is not writable on NixOS.
- The scanner side of the DCP-750CN is handled by [nixos/services/scanning/](../scanning/README.md).

## References

- Service module index: [nixos/services/README.md](../README.md)
- NixOS printing module: <https://wiki.nixos.org/wiki/Printing>
