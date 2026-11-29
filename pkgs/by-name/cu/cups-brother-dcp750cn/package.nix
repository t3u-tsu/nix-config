{
  lib,
  stdenv,
  fetchurl,
  dpkg,
  makeBinaryWrapper,
  patchelf,
  ghostscript,
  a2ps,
  file,
  coreutils,
  gnused,
  gnugrep,
  gawk,
  which,
  psutils,
  pkgsi686Linux,
}:

let
  model = "dcp750cn";
  modelDir = "$out/usr/local/Brother/Printer/${model}";
in
stdenv.mkDerivation (finalAttrs: {
  pname = "cups-brother-${model}";
  version = "1.0.1-1";

  lprDeb = fetchurl {
    url = "https://download.brother.com/welcome/dlf100501/${model}lpr-${finalAttrs.version}.i386.deb";
    hash = "sha256-vLQQa7aSUeQQnHQO5VFo8jpxqPx5nlQx0zNcBuWs6Lg=";
  };

  # Same wrapper script as the cupswrapper deb plus the GPL source of
  # brcupsconfpt1, built natively here instead of shipping the i386 binary
  # from the deb.
  gplSrc = fetchurl {
    url = "https://download.brother.com/welcome/dlf100504/ink3_GPL_src_101-1.tar.gz";
    hash = "sha256-CwNvExglVOMpUu9RWgik2EFczTWvOrQ8b7Mxy4QLjMM=";
  };

  dontUnpack = true;
  strictDeps = true;
  dontStrip = true;
  dontPatchELF = true;

  nativeBuildInputs = [
    dpkg
    makeBinaryWrapper
    patchelf
  ];

  buildPhase = ''
    runHook preBuild

    tar -xzf ${finalAttrs.gplSrc}
    # Fix stack buffer overflows triggered by _FORTIFY_SOURCE when CUPS passes
    # long option strings (e.g. job-uuid alongside PageSize/media).
    substituteInPlace ink3_GPL_src_101-1/cupswrapper${model}_src/brcupsconfig/brcupsconfig.c \
      --replace-fail "strcpy(media_command,p+strlen(MEDIAEQ1));" "strncpy(media_command,p+strlen(MEDIAEQ1),sizeof(media_command)-1);" \
      --replace-fail "strcpy(media_command,p+strlen(MEDIAEQ2));" "strncpy(media_command,p+strlen(MEDIAEQ2),sizeof(media_command)-1);" \
      --replace-fail "strcpy(output[i],p);" "strncpy(output[i],p,29); output[i][29] = 0;" \
      --replace-fail "option[sizeof(option)] = 0;" "option[sizeof(option)-1] = 0;" \
      --replace-fail 'sprintf(tmp,"%s  %s",tmp_op,tmp_n );' 'snprintf(tmp,sizeof(tmp),"%s  %s",tmp_op,tmp_n);' \
      --replace-fail 'sprintf(tmp,"%s  %s",PPDdefaultN[i].value,' 'snprintf(tmp,sizeof(tmp),"%s  %s",PPDdefaultN[i].value,' \
      --replace-fail 'strcpy(command_array[i].value, value);' 'strncpy(command_array[i].value, value, sizeof(command_array[i].value)-1); command_array[i].value[sizeof(command_array[i].value)-1] = 0;' \
      --replace-fail 'strcpy( command_array[i].option ,option);' 'strncpy(command_array[i].option, option, sizeof(command_array[i].option)-1); command_array[i].option[sizeof(command_array[i].option)-1] = 0;' \
      --replace-fail 'strcpy( command_array[i].value  ,value);' 'strncpy(command_array[i].value, value, sizeof(command_array[i].value)-1); command_array[i].value[sizeof(command_array[i].value)-1] = 0;'
    cc -o brcupsconfpt1 ink3_GPL_src_101-1/cupswrapper${model}_src/brcupsconfig/brcupsconfig.c

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/bin $out/lib/cups/filter $out/share/cups/model
    dpkg-deb -x ${finalAttrs.lprDeb} $out

    substituteInPlace ${modelDir}/lpd/filter${model} \
      --replace-fail "BR_PRT_PATH=/usr/local/Brother" "BR_PRT_PATH=$out/usr/local/Brother" \
      --replace-fail "RCFILE=\`eval echo \$BR_PRT_PATH/inf/brPRINTERrc | eval sed 's/PRINTER/\"\$PRINTER_TMP\"/'\`" \
      'RCFILE="''${BR_JOB_INF:-$BR_PRT_PATH/inf}/br${model}rc"'

    substituteInPlace ${modelDir}/inf/br${model}rc \
      --replace-fail "PaperType=Letter" "PaperType=A4"

    patchelf --set-interpreter ${pkgsi686Linux.glibc.out}/lib/ld-linux.so.2 \
      --set-rpath ${lib.makeLibraryPath [ pkgsi686Linux.glibc ]} \
      ${modelDir}/lpd/br${model}filter

    # The proprietary i386 brprintconf binary links fopen@GLIBC_2.1 and
    # rename@GLIBC_2.0 so libredirect cannot intercept its writes to
    # /usr/local/Brother; remove it and provide a shim targeting BR_JOB_INF.
    rm -f $out/usr/bin/brprintconf_${model}
    rm -f ${modelDir}/inf/setupPrintcapij
    rmdir --ignore-fail-on-non-empty $out/usr/bin
    cat > $out/bin/brprintconf_${model} <<'EOF'
    #!${stdenv.shell}
    rc="''${BR_JOB_INF:?}/br${model}rc"
    case "$1" in
      -md) key=Media ;;
      -reso) key=RResolution ;;
      -bidir) key=BiDirPrint ;;
      -mirro) key=MirrorPrint ;;
      -pt) key=PaperType ;;
      -thick) key=PaperThick ;;
      -feed) key=PaperSource ;;
      -copy) key=Copies ;;
      -corm) key=ColorOrMono ;;
      -collate) key=Collate ;;
      -doc) key=Document ;;
      -cm) key=ColorMatch ;;
      -ht) key=HalfTone ;;
      -ce) key=ColorEnhance ;;
      -sd) key=SlowDrying ;;
      -brit) key=Brightness ;;
      -cont) key=Contrast ;;
      -red) key=RedKey ;;
      -green) key=GreenKey ;;
      -blue) key=BlueKey ;;
      *) exit 0 ;;
    esac
    val=$(printf '%s' "$2" | sed 's/[&\\/]/\\&/g')
    sed -i "s|^''${key}=.*|''${key}=''${val}|" "$rc"
    EOF
    chmod +x $out/bin/brprintconf_${model}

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

    mkdir -p ${modelDir}/cupswrapper
    cp brcupsconfpt1 ${modelDir}/cupswrapper/brcupsconfpt1

    # The upstream installer script emits the PPD and the CUPS filter; run it
    # with every install destination rewritten into the store output. The
    # heredoc bodies expand with the same prefixes, so the generated filter
    # and PPD land on the substituted paths as well.
    cp ink3_GPL_src_101-1/cupswrapper${model}_src/SCRIPT/cupswrapper${model} cupswrapper${model}
    substituteInPlace cupswrapper${model} \
      --replace-fail /usr/local/Brother $out/usr/local/Brother \
      --replace-fail /usr/share/cups/model $out/share/cups/model \
      --replace-fail /usr/lib/cups/filter $out/lib/cups/filter \
      --replace-fail /usr/lib64/cups/filter $out/lib/cups/filter
    sh cupswrapper${model}

    # Injected into the script body instead of wrapProgram --run because the
    # wrapper's exec drops traps; BR_JOB_INF reaches the brprintconf shim and
    # the RCFILE fallback in the LPR filter.
    substituteInPlace $out/lib/cups/filter/brlpdwrapper${model} \
      --replace-fail 'PPDC=`printenv | grep "PPD="`' 'PPDC=`printenv | grep "^PPD="`' \
      --replace-fail /usr/bin/psnup ${psutils}/bin/psnup \
      --replace-fail 'INPUT_TEMP_PS=`mktemp /tmp/br_input_ps.XXXXXX`' \
      "INPUT_TEMP_PS=\`mktemp /tmp/br_input_ps.XXXXXX\`
    BR_JOB_INF=\`mktemp -d /tmp/br_inf.XXXXXX\`
    trap 'rm -rf \"\$BR_JOB_INF\"' EXIT
    cp -r $out/usr/local/Brother/Printer/${model}/inf/. \"\$BR_JOB_INF/\"
    chmod -R u+w \"\$BR_JOB_INF\"
    export BR_JOB_INF"

    wrapProgram $out/lib/cups/filter/brlpdwrapper${model} \
      --prefix PATH ":" "${
        lib.makeBinPath [
          coreutils
          gnused
          gnugrep
          psutils
        ]
      }:$out/bin"

    runHook postInstall
  '';

  meta = {
    homepage = "https://support.brother.co.jp/j/b/producttop.aspx?c=jp&lang=ja&prod=${model}";
    downloadPage = "https://support.brother.co.jp/j/b/downloadlist.aspx?c=jp&lang=ja&prod=${model}&os=128";
    description = "Brother DCP-750CN LPR and CUPS printer driver";
    sourceProvenance = with lib.sourceTypes; [
      binaryNativeCode
      fromSource
    ];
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
})
