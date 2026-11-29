{
  lib,
  stdenv,
  fetchurl,
  patchelf,
  udevCheckHook,
  libusb-compat-0_1,
}:

stdenv.mkDerivation (finalAttrs: {
  pname = "brscan2";
  version = "0.2.5-1";

  src = fetchurl {
    url = "https://download.brother.com/welcome/dlf006637/brscan2-${finalAttrs.version}.amd64.deb";
    hash = "sha256-xjZw9hJhYdGIsO+77ZnRxYS/sPd6txjHqZ6IqMklp34=";
  };

  strictDeps = true;
  nativeBuildInputs = [
    patchelf
    udevCheckHook
  ];
  buildInputs = [ libusb-compat-0_1 ];
  dontBuild = true;
  doInstallCheck = true;

  unpackPhase = ''
    runHook preUnpack
    ar x $src
    tar xzf data.tar.gz
    runHook postUnpack
  '';

  postPatch = ''
    patchelf --set-interpreter ${stdenv.cc.libc}/lib/ld-linux${lib.optionalString stdenv.hostPlatform.is64bit "-x86-64"}.so.2 \
      usr/local/Brother/sane/brsaneconfig2
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/usr/local/Brother $out/lib/sane $out/lib $out/bin \
      $out/etc/sane.d/dll.d $out/etc/udev/rules.d
    cp -r usr/local/Brother/sane $out/usr/local/Brother/

    cp usr/lib64/sane/libsane-brother2.so.1.0.7 $out/lib/sane/
    ln -s libsane-brother2.so.1.0.7 $out/lib/sane/libsane-brother2.so.1
    ln -s libsane-brother2.so.1.0.7 $out/lib/sane/libsane-brother2.so
    patchelf --set-rpath ${libusb-compat-0_1}/lib:$out/lib $out/lib/sane/libsane-brother2.so.1.0.7

    for lib in libbrcolm2 libbrscandec2; do
      real=$(basename usr/lib64/$lib.so.*.*.*)
      cp usr/lib64/$real $out/lib/
      ln -s $real $out/lib/$lib.so.1
      ln -s $lib.so.1 $out/lib/$lib.so
      patchelf --set-rpath $out/lib $out/lib/$real
    done

    ln -s $out/usr/local/Brother/sane/brsaneconfig2 $out/bin/brsaneconfig2

    echo brother2 > $out/etc/sane.d/dll.d/brother2.conf

    {
      cat <<'RULES'
    # Brother MFP scanner interfaces, from brother-udev-rule-type1 1.0.0-1
    # (NN-brother-mfp-type1.rules) with legacy SYSFS keys rewritten to ATTR.
    ACTION!="add", GOTO="brother_mfp_end"
    SUBSYSTEM=="usb", GOTO="brother_mfp_udev_1"
    SUBSYSTEM!="usb_device", GOTO="brother_mfp_end"
    LABEL="brother_mfp_udev_1"
    ATTRS{idVendor}=="04f9", GOTO="brother_mfp_udev_2"
    GOTO="brother_mfp_end"
    LABEL="brother_mfp_udev_2"
    ATTRS{bInterfaceClass}=="0ff", ATTRS{bInterfaceSubClass}=="0ff", ATTRS{bInterfaceProtocol}=="0ff", ENV{libsane_matched}="yes"
    # The interface-level match above never fires on the parent usb_device,
    # where DEVNAME lives; tag every brscan2 model ID so NixOS scanner ACL and
    # systemd uaccess rules grant access to the /dev/bus/usb node.
    RULES
      grep -h -E '^0x[0-9a-fA-F]+,' \
        usr/local/Brother/sane/Brsane2.ini \
        usr/local/Brother/sane/models2/*.ini \
        | awk -F, '{ printf "ENV{DEVTYPE}==\"usb_device\", ATTRS{idProduct}==\"%04x\", ENV{libsane_matched}=\"yes\"\n", strtonum($1) }' \
        | sort -u
      echo 'LABEL="brother_mfp_end"'
    } > $out/etc/udev/rules.d/60-brother-brscan2.rules

    runHook postInstall
  '';

  dontStrip = true;
  dontPatchELF = true;

  # Brother's SANE EULA mixes GPLv2 and non-GPL modules and requires
  # passing the same sublicense terms on to recipients.
  # https://support.brother.co.jp/j/s/support/agreement/agree_sane.html
  meta = {
    homepage = "https://support.brother.co.jp/j/b/producttop.aspx?c=jp&lang=ja&prod=dcp750cn";
    downloadPage = "https://support.brother.co.jp/j/b/downloadlist.aspx?c=jp&lang=ja&prod=dcp750cn&os=128";
    description = "Brother brscan2 SANE backend driver";
    sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
    license = with lib.licenses; [
      gpl2Plus
      unfree
    ];
    platforms = [ "x86_64-linux" ];
  };
})
