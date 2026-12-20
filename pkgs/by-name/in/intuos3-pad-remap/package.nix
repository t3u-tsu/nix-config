{
  lib,
  stdenv,
}:

stdenv.mkDerivation (finalAttrs: {
  pname = "intuos3-pad-remap";
  version = "0.1.0";

  src = ./src;

  strictDeps = true;

  makeFlags = [
    "PREFIX=$(out)"
  ];

  meta = {
    description = "Remap Wacom Intuos3 pad ExpressKeys and touch strips via evdev/uinput";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux;
    mainProgram = "intuos3-pad-remap";
  };
})
