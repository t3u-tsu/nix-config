{
  lib,
  stdenv,
  fetchurl,
  dpkg,
  makeWrapper,
  ghostscript,
  a2ps,
  file,
  coreutils,
  gnused,
  gnugrep,
  gawk,
  which,
  pkgsi686Linux,
}:

let
  version = "1.0.1-1";
  model = "dcp750cn";
  modelDir = "\$out/usr/local/Brother/Printer/${model}";

  lprDeb = fetchurl {
    url = "https://download.brother.com/welcome/dlf100501/${model}lpr-${version}.i386.deb";
    hash = "sha256-vLQQa7aSUeQQnHQO5VFo8jpxqPx5nlQx0zNcBuWs6Lg=";
  };

  cupsDeb = fetchurl {
    url = "https://download.brother.com/welcome/dlf100503/${model}cupswrapper-${version}.i386.deb";
    hash = "sha256-nxJS0mXyrnpcvj6s1pH3OB0ybmfuowIFDmbjCRHi8mg=";
  };

  # Same wrapper script as in cupsDeb plus the GPL source of brcupsconfpt1,
  # built natively here instead of shipping the i386 binary from the deb.
  gplSrc = fetchurl {
    url = "https://download.brother.com/welcome/dlf100504/ink3_GPL_src_101-1.tar.gz";
    hash = "sha256-CwNvExglVOMpUu9RWgik2EFczTWvOrQ8b7Mxy4QLjMM=";
  };
in
stdenv.mkDerivation {
  pname = "brother-${model}";
  inherit version;

  dontUnpack = true;
  strictDeps = true;

  nativeBuildInputs = [
    dpkg
    makeWrapper
  ];

  buildPhase = ''
    runHook preBuild

    tar -xzf ${gplSrc}
    cc -o brcupsconfpt1 ink3_GPL_src_101-1/cupswrapper${model}_src/brcupsconfig/brcupsconfig.c

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/lib/cups/filter $out/share/cups/model
    dpkg-deb -x ${lprDeb} $out
    dpkg-deb -x ${cupsDeb} $out

    substituteInPlace ${modelDir}/lpd/filter${model} \
      --replace-fail "BR_PRT_PATH=/usr/local/Brother" "BR_PRT_PATH=$out/usr/local/Brother"

    # The rc file drives the rasterizer and defaults to Letter paper.
    substituteInPlace ${modelDir}/inf/br${model}rc \
      --replace-fail "PaperType=Letter" "PaperType=A4"

    patchelf --set-interpreter ${pkgsi686Linux.glibc.out}/lib/ld-linux.so.2 \
      --set-rpath ${lib.makeLibraryPath [ pkgsi686Linux.glibc ]} \
      ${modelDir}/lpd/br${model}filter
    patchelf --set-interpreter ${pkgsi686Linux.glibc.out}/lib/ld-linux.so.2 \
      --set-rpath ${lib.makeLibraryPath [ pkgsi686Linux.glibc ]} \
      $out/usr/bin/brprintconf_${model}

    wrapProgram ${modelDir}/lpd/filter${model} \
      --prefix PATH ":" ${
        lib.makeBinPath [
          ghostscript
          a2ps
          file
          gnused
          gnugrep
          coreutils
          gawk
          which
        ]
      }

    cp brcupsconfpt1 ${modelDir}/cupswrapper/brcupsconfpt1

    # The upstream installer script emits the PPD and the CUPS filter; run it
    # with every install destination rewritten into the store output. The
    # heredoc bodies expand with the same prefixes, so the generated filter
    # and PPD land on the substituted paths as well.
    cp ${modelDir}/cupswrapper/cupswrapper${model} cupswrapper${model}
    substituteInPlace cupswrapper${model} \
      --replace-fail /usr/local/Brother $out/usr/local/Brother \
      --replace-fail /usr/share/cups/model $out/share/cups/model \
      --replace-fail /usr/lib/cups/filter $out/lib/cups/filter \
      --replace-fail /usr/lib64/cups/filter $out/lib/cups/filter
    sh cupswrapper${model}

    # brcupsconfpt1 execs brprintconf per CUPS option; without a writable
    # /usr/local/Brother every call fails, so keep the per-job noise out of ErrorLog.
    substituteInPlace $out/lib/cups/filter/brlpdwrapper${model} \
      --replace-fail ">> /dev/null" ">> /dev/null 2> /dev/null"

    wrapProgram $out/lib/cups/filter/brlpdwrapper${model} \
      --prefix PATH ":" ${
        lib.makeBinPath [
          coreutils
          gnused
          gnugrep
        ]
      }

    runHook postInstall
  '';

  # Without a writable /usr/local/Brother, brprintconf cannot persist per-job
  # CUPS options; jobs print with the rc defaults patched above.
  meta = {
    homepage = "https://support.brother.co.jp/j/b/producttop.aspx?c=jp&lang=ja&prod=${model}";
    downloadPage = "https://support.brother.co.jp/j/b/downloadlist.aspx?c=jp&lang=ja&prod=${model}&os=128";
    description = "Brother DCP-750CN LPR and CUPS printer driver";
    sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
    # GPLv2+ shell wrappers and brcupsconfpt1 built from Brother's GPL
    # source, plus i386 filter binaries under the Brother driver EULA, which
    # grants a royalty-free, non-exclusive right to copy, redistribute,
    # modify and publish the software.
    license = [
      lib.licenses.gpl2Plus
      lib.licenses.unfreeRedistributable
    ];
    platforms = [
      "x86_64-linux"
      "i686-linux"
    ];
  };
}
