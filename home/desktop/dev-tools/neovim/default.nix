{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.my.home.desktop.dev-tools.neovim;
  juliaPkg = config.my.home.desktop.dev-tools.julia.package;
  palette = import ../../../../lib/palette.nix;

  oilsVim = pkgs.vimUtils.buildVimPlugin {
    pname = "oils.vim";
    version = "0-unstable-2025-06-14";
    src = pkgs.fetchFromGitHub {
      owner = "oils-for-unix";
      repo = "oils.vim";
      rev = "7f9f6cd2192a67c0e20c0300988fed75a93b65b5";
      hash = "sha256-Jjg//1iguDAt2kivLtJHkndU98GVKrLInCP62BAcW3Y=";
    };
  };

  treesitter = pkgs.vimPlugins.nvim-treesitter.withPlugins (
    p:
    map (language: p.${language}) [
      "bash"
      "lua"
      "markdown"
      "markdown_inline"
      "nix"
      "perl"
      "typst"
      "vim"
      "vimdoc"
    ]
  );

  treesitterBundle = pkgs.symlinkJoin {
    name = "nvim-treesitter-bundle";
    paths = [
      treesitter
    ]
    ++ treesitter.dependencies
    ++ lib.optional cfg.julia.enable pkgs.vimPlugins.nvim-treesitter.queries.julia;
  };

  neovimPlugins = pkgs.linkFarm "nvim-lazy-plugins" (
    lib.mapAttrsToList (name: path: { inherit name path; }) {
      "lazy.nvim" = pkgs.vimPlugins.lazy-nvim;
      "nvim-cmp" = pkgs.vimPlugins.nvim-cmp;
      "cmp-nvim-lsp" = pkgs.vimPlugins.cmp-nvim-lsp;
      "cmp-buffer" = pkgs.vimPlugins.cmp-buffer;
      "cmp-path" = pkgs.vimPlugins.cmp-path;
      "LuaSnip" = pkgs.vimPlugins.luasnip;
      "cmp_luasnip" = pkgs.vimPlugins.cmp_luasnip;
      "cmp-latex-symbols" = pkgs.vimPlugins.cmp-latex-symbols;
      "direnv.vim" = pkgs.vimPlugins.direnv-vim;
      "gitsigns.nvim" = pkgs.vimPlugins.gitsigns-nvim;
      "nvim-lspconfig" = pkgs.vimPlugins.nvim-lspconfig;
      "lualine.nvim" = pkgs.vimPlugins.lualine-nvim;
      "nvim-web-devicons" = pkgs.vimPlugins.nvim-web-devicons;
      "oil.nvim" = pkgs.vimPlugins.oil-nvim;
      "telescope.nvim" = pkgs.vimPlugins.telescope-nvim;
      "plenary.nvim" = pkgs.vimPlugins.plenary-nvim;
      "nvim-treesitter" = treesitterBundle;
      "typst-preview.nvim" = pkgs.vimPlugins.typst-preview-nvim;
      "oils.vim" = oilsVim;
    }
  );

  juliaLspBuildSysimage = pkgs.writeYshApplication {
    name = "julia-lsp-build-sysimage";
    runtimeInputs = [ juliaPkg ];
    text = ''
      var depot = ""
      var depot_env = get(ENV, 'JULIA_DEPOT_PATH', "")
      if (depot_env !== "") {
        var first = depot_env.split(':')[0]
        if (first !== "") {
          setvar depot = first
        }
      }
      if (depot === "") {
        setvar depot = "$[ENV.HOME]/.julia"
      }
      var env_dir = "$depot/environments/nvim-lspconfig"
      var builder_dir = "$depot/environments/nvim-lspconfig-builder"
      var sysimage = "$env_dir/languageserver.so"

      mkdir -p $env_dir
      if ! test -f "$env_dir/Project.toml" {
        julia --project="$env_dir" -e 'using Pkg; Pkg.add("LanguageServer"); Pkg.precompile()'
      }

      if ! test -f "$builder_dir/Project.toml" {
        julia --project="$builder_dir" -e 'using Pkg; Pkg.add(["LanguageServer", "PackageCompiler"])'
      }

      ... julia --project="$builder_dir" -e 'using Pkg; Pkg.instantiate(); using PackageCompiler; PackageCompiler.create_sysimage(["LanguageServer"]; sysimage_path=ARGS[1], project=ARGS[2])'
        "$sysimage" "$env_dir";
    '';
  };
in
{
  options.my.home.desktop.dev-tools.neovim = {
    enable = lib.mkEnableOption "Neovim text editor";
    julia.enable = lib.mkEnableOption "Julia LSP and Tree-sitter support for Neovim";
  };

  config = lib.mkIf cfg.enable {
    my.home.desktop.dev-tools.neovim.julia.enable =
      lib.mkDefault config.my.home.desktop.dev-tools.julia.enable;

    home = {
      sessionVariables = {
        EDITOR = "nvim";
        VISUAL = "nvim";
      };
      packages = lib.mkIf cfg.julia.enable [ juliaLspBuildSysimage ];
    };

    programs.neovim = {
      enable = true;
      viAlias = true;
      vimAlias = true;
      plugins = [ pkgs.vimPlugins.lazy-nvim ];
      extraPackages = with pkgs; [
        bash-language-server
        gcc
        lua-language-server
        perlnavigator
        tinymist
        tree-sitter
        websocat
      ];
      initLua = ''
        vim.g.nix_palette = {
          bg = "${palette.bg}",
          bg2 = "${palette.bg2}",
          bg3 = "${palette.bg3}",
          dim = "${palette.dim}",
          fg = "${palette.fg}",
          fg2 = "${palette.fg2}",
          primary = "${palette.primary}",
          secondary = "${palette.secondary}",
          tertiary = "${palette.tertiary}",
          err = "${palette.err}",
        }
        vim.g.nix_lazy_plugins_dir = "${neovimPlugins}"
      ''
      + builtins.readFile ./config/init.lua;
    };

    xdg.configFile = {
      "nvim/lua".source = ./config/lua;
      "nvim/after".source = ./config/after;
      "nvim/parser/julia.so" = lib.mkIf cfg.julia.enable {
        source = "${pkgs.tree-sitter-grammars.tree-sitter-julia}/parser";
      };
    };
  };
}
