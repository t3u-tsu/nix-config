{ inputs, config, ... }:
let
  flakeConfig = config;
in
{
  imports = [ inputs.git-hooks.flakeModule ];

  perSystem =
    {
      pkgs,
      config,
      system,
      ...
    }:
    let
      pkgsYsh = pkgs.extend flakeConfig.flake.overlays.default;
      # npm-installed workerd links against /lib64/ld-linux-x86-64.so.2; copy and patchelf
      # into a user cache so pnpm's content-addressable store stays untouched.
      nixWorkerd = pkgsYsh.writeYshApplication {
        name = "nix-workerd";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.findutils
          pkgs.patchelf
        ];
        text = ''
          var src = ""
          var dir = $(pwd)
          while (dir !== "/" and dir !== "") {
            var candidate = ""
            if test -d "$dir/node_modules/.pnpm" {
              shopt --unset verbose_errexit {
                try {
                  setvar candidate = $(find "$dir/node_modules/.pnpm" -maxdepth 6 -path "*/@cloudflare+workerd-linux-*/node_modules/@cloudflare/workerd-linux-*/bin/workerd" -type f -print -quit 2>/dev/null)
                }
              }
            }
            if (candidate !== "") {
              setvar src = candidate
              break
            }
            var parent = $(dirname $dir)
            if (parent === dir) { break }
            setvar dir = parent
          }
          if (src === "") {
            shopt --unset verbose_errexit {
              try {
                setvar src = $(find "${pkgsYsh.unstable.cf}/lib/cf/node_modules/.pnpm" -maxdepth 6 -path "*/@cloudflare+workerd-linux-*/node_modules/@cloudflare/workerd-linux-*/bin/workerd" -type f -print -quit 2>/dev/null)
              }
            }
            if (src === "") {
              echo "nix-workerd: workerd binary not found" >&2
              exit 1
            }
            exec $src @ARGV
          }
          var hash = $(sha256sum $src).split(' ')[0]
          var cache_root = get(ENV, 'XDG_CACHE_HOME', "")
          if (cache_root === "") {
            var home = get(ENV, 'HOME', "")
            if (home === "") {
              echo "nix-workerd: XDG_CACHE_HOME or HOME must be set" >&2
              exit 1
            }
            setvar cache_root = "$home/.cache"
          }
          var cache_dir = "$cache_root/nix-workerd"
          var cached = "$cache_dir/workerd-$hash"
          if ! test -x $cached {
            mkdir -p $cache_dir
            var tmp = $(mktemp "$cached.tmp.XXXXXX")
            trap --add EXIT { rm -f $tmp }
            cp -f $src $tmp
            chmod u+w,u+x $tmp
            patchelf --set-interpreter "${pkgs.stdenv.cc.bintools.dynamicLinker}" $tmp
            mv -f $tmp $cached
          }
          exec $cached @ARGV
        '';
      };
    in
    {
      formatter = pkgs.nixfmt-tree;

      pre-commit.check.enable = system == "x86_64-linux";

      pre-commit.settings.hooks = {
        treefmt = {
          enable = true;
          description = "Format Nix files with treefmt (nixfmt)";
          package = pkgs.nixfmt-tree;
          files = "\\.nix$";
          entry = "${pkgs.nixfmt-tree}/bin/treefmt --fail-on-change --no-cache";
        };
        statix.enable = true;
        convco.enable = true;
        # nvfetcher writes `_sources/generated.json` without a trailing newline.
        end-of-file-fixer = {
          enable = true;
          excludes = [ "^_sources/generated\\.(json|nix)$" ];
        };
        trim-trailing-whitespace.enable = true;
        # shellcheck -x follows source= directives.
        shellcheck = {
          enable = true;
          files = "\\.sh$";
          entry = "${pkgs.shellcheck}/bin/shellcheck -x";
        };
        ysh-check = {
          enable = true;
          name = "ysh-check";
          description = "Check syntax of YSH scripts";
          files = "\\.ysh$";
          entry = "${
            pkgsYsh.writeYshApplication {
              name = "ysh-check";
              runtimeInputs = [ pkgsYsh.oils-for-unix ];
              text = ''
                for f in (ARGV) {
                  ysh -n -- $f >/dev/null
                }
              '';
            }
          }/bin/ysh-check";
        };
        ja-punctuation = {
          enable = true;
          name = "ja-punctuation";
          description = "Replace 、。 with ，． in Japanese docs";
          files = "\\.md$";
          # Rewrites files in place and exits 1 when it changed one, so the fix is re-staged.
          entry = "${
            pkgsYsh.writeYshApplication {
              name = "fix-ja-punctuation";
              text = ''
                var status = 0
                for f in (ARGV) {
                  var content = ""
                  read --all (&content) < $f
                  var lines = content.split(u'\n')
                  var in_fence = false
                  var fence = null
                  var out = []
                  for line in (lines) {
                    var indent = 0
                    while (indent < 4 and indent < len(line) and line[indent] === ' ') {
                      setvar indent += 1
                    }
                    var body = line[indent:]
                    var marker = null
                    if (indent <= 3 and len(body) >= 3 and (body[0:3] === '```' or body[0:3] === '~~~')) {
                      var fence_char = body[0]
                      var width = 0
                      while (width < len(body) and body[width] === fence_char) {
                        setvar width += 1
                      }
                      setvar marker = body[0:width]
                    }
                    if (in_fence) {
                      call out->append(line)
                      if (marker !== null and marker[0] === fence[0] and len(marker) >= len(fence) and len(marker) === len(body.trimEnd())) {
                        setvar in_fence = false
                      }
                      continue
                    }
                    if (marker !== null) {
                      setvar in_fence = true
                      setvar fence = marker
                      call out->append(line)
                      continue
                    }
                    var chunks = []
                    var in_code = false
                    var i = 0
                    while (i < len(line)) {
                      var is_tick = line[i] === '`'
                      var j = i
                      while (j < len(line) and (line[j] === '`') === is_tick) {
                        setvar j += 1
                      }
                      var chunk = line[i:j]
                      if (is_tick or in_code) {
                        call chunks->append(chunk)
                      } else {
                        call chunks->append(chunk.replace('、', '，').replace('。', '．'))
                      }
                      if (is_tick) {
                        setvar in_code = not in_code
                      }
                      setvar i = j
                    }
                    call out->append(join(chunks, ""))
                  }
                  var fixed = join(out, u'\n')
                  if (fixed !== content) {
                    echo $"FIXED: $f replaced 、。 with ，．"
                    write --end "" -- $fixed > $f
                    setvar status = 1
                  }
                }
                exit $status
              '';
            }
          }/bin/fix-ja-punctuation";
        };
        docs-check = {
          enable = true;
          name = "docs-check";
          description = "Lint markdown prose and validate relative links and heading anchors";
          files = "\\.md$";
          entry = "${pkgs.perl}/bin/perl scripts/docs/check.pl";
        };
        no-em-dash = {
          enable = true;
          name = "no-em-dash";
          description = "Reject U+2014 em dashes in source code";
          files = "\\.(nix|ts|tsx|js|mjs|go|ysh|sh|pl|tf)$";
          excludes = [ "^scripts/docs/check\\.pl$" ];
          entry = "${pkgs.perl}/bin/perl -CSD -ne 'if (/\\x{2014}/) { print STDERR \"$ARGV:$.: em dash found: $_\"; $ec = 1 } END { exit($ec // 0) }'";
        };
      };

      devShells = {
        default = pkgs.mkShell {
          packages = [
            config.agenix-rekey.package
            pkgs.age
            pkgs.bitwarden-cli
            pkgsYsh.unstable.cf
            pkgs.cloudflared
            pkgs.convco
            pkgs.curl
            pkgs.dig
            pkgs.gh
            pkgs.git
            pkgs.google-cloud-sdk
            pkgs.just
            pkgs.mkpasswd
            pkgs.nebula
            pkgs.nh
            pkgs.nil
            pkgs.nix-tree
            pkgs.nixfmt-tree
            pkgs.nodejs
            pkgs.nvfetcher
            pkgsYsh.oils-for-unix
            pkgs.opentofu
            pkgs.openssh
            pkgs.openssl
            pkgs.perl
            pkgs.perlnavigator
            pkgs.pnpm
            pkgs.ssh-to-age
          ];
          MINIFLARE_WORKERD_PATH = "${nixWorkerd}/bin/nix-workerd";
          inputsFrom = [ config.pre-commit.devShell ];
        };

        convco = pkgs.mkShell {
          packages = [ pkgs.convco ];
        };

        ysh-test = pkgs.mkShell {
          packages = [
            pkgsYsh.oils-for-unix
            pkgs.age
            pkgs.coreutils
            pkgs.just
            pkgs.nix
            pkgs.openssh
            pkgs.openssl
            pkgs.perl
          ];
        };
      };
    };
}
