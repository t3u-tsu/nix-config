# Printing (`nixos/services/printing/`)

USB and network printing via CUPS with the Brother DCP-750CN proprietary driver.

## Modules

| File | Description | Options / Notes |
| :--- | :--- | :--- |
| [default.nix](default.nix) | CUPS server, the `cups-brother-dcp750cn` driver, and a declarative `DCP-750CN` queue. | `my.services.printing.enable`, `my.services.printing.deviceUri`, `my.services.printing.ppdOptions` |

`my.services.printing.deviceUri` sets the CUPS device URI of the queue, e.g. `socket://<ip>:9100` (AppSocket/JetDirect) or `usb://Brother/DCP-750CN?serial=<serial>`.

`my.services.printing.ppdOptions` sets the PPD default options of the queue (attrs of strings), e.g. `{ PageSize = "A4"; BRMonoColor = "BrMono"; }` for A4 grayscale defaults.

The driver package in `pkgs/by-name/cu/cups-brother-dcp750cn/` bundles the i386 LPR filter from Brother's LPR deb and builds the PPD and CUPS filter from the upstream installer script in Brother's GPL source, with `brcupsconfpt1` compiled from the same GPL source. The shell wrappers are GPLv2+, the binaries fall under the Brother driver EULA (which grants redistribution rights), so `meta.license` is `gpl2Plus` + `unfreeRedistributable`. N-up printing works through `psutils` (`psnup`).

## Limitations

- Per-job CUPS options (paper size, media type, color/grayscale, quality) work via a `brprintconf_dcp750cn` shim writing to a per-job temporary copy of `brdcp750cnrc` (`BR_JOB_INF`). Only persistent option defaults remain read-only in the store because `/usr/local/Brother` is not writable on NixOS (the rc file is patched to A4).
- The scanner side of the DCP-750CN is handled by [nixos/services/scanning/](../scanning/README.md).

## References

- Service module index: [nixos/services/README.md](../README.md)
- NixOS printing module: <https://wiki.nixos.org/wiki/Printing>
