vim.opt.rtp:prepend(vim.g.nix_lazy_plugins_dir .. "/lazy.nvim")

require("lazy").setup({
  spec = {
    { import = "plugins" },
  },
  defaults = {
    lazy = true,
  },
  dev = {
    path = vim.g.nix_lazy_plugins_dir,
    patterns = { "" },
    fallback = false,
  },
  rocks = {
    enabled = false,
  },
  pkg = {
    enabled = false,
  },
  install = {
    missing = false,
  },
  lockfile = vim.fn.stdpath("data") .. "/lazy-lock.json",
  checker = {
    enabled = false,
  },
  change_detection = {
    enabled = false,
    notify = false,
  },
  performance = {
    reset_packpath = false,
  },
})
