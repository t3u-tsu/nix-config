# nix-config

[![Nix Flake Check](https://github.com/t3u-tsu/nix-config/actions/workflows/nix-check.yml/badge.svg)](https://github.com/t3u-tsu/nix-config/actions/workflows/nix-check.yml)
[![Scheduled Auto Update](https://github.com/t3u-tsu/nix-config/actions/workflows/auto-update.yml/badge.svg)](https://github.com/t3u-tsu/nix-config/actions/workflows/auto-update.yml)
![NixOS](https://img.shields.io/badge/NixOS-26.11-blue.svg?logo=NixOS&logoColor=white)
![Nix Flakes](https://img.shields.io/badge/Nix%20Flakes-Enabled-blueviolet.svg?logo=NixOS&logoColor=white)
[![License](https://img.shields.io/github/license/t3u-tsu/nix-config)](https://github.com/t3u-tsu/nix-config/blob/main/LICENSE)

[English](README.md)

Nix Flakes でデスクトップ，サーバー群，ネットワークゲートウェイを一元管理する宣言的 NixOS 設定．

## 技術スタック

| 構成要素 | 採用技術 |
| :--- | :--- |
| OS | NixOS 26.11 |
| WM / コンポジタ | niri (Wayland) |
| デスクトップシェル / バー | Noctalia |
| シェル | zsh + pure + Atuin |
| ターミナル | Ghostty |
| エディタ | Neovim |
| ブラウザ | Zen Browser |
| カラーテーマ | Vesper |
| シークレット管理 | agenix-rekey + agenix + age |
| キーリング | oo7 + systemd-creds |
| メッシュ VPN | Nebula |
| 帯域外 SSH / フェイルオーバー | Cloudflare Tunnel + Cloudflare Workers + GCP (Compute Engine) |
| バックアップ | Restic + ZFS Mirror |
| 運用スクリプト | YSH (Oils) + just |
| IaC | OpenTofu |

## ディレクトリ構成

- [flake.nix](flake.nix): flake-parts エントリポイント
- [flake/](flake/): flake-parts モジュール群
- [pkgs/](pkgs/): カスタム Nix パッケージ群
- [lib/](lib/): 共通 Nix ライブラリとフリート定義
- [nixos/](nixos/): 全ホスト共通のシステムレベル NixOS モジュール群
- [home/](home/): Home Manager ユーザー環境モジュール群
- [hosts/](hosts/): マシン固有の設定・ハードウェア定義
- [secrets/](secrets/): agenix-rekey で暗号化された秘密情報
- [scripts/](scripts/): クラスタ運用・保守スクリプト
- [just/](just/): 用途別の `just` レシピ群
- [terraform/](terraform/): クラウドフェイルオーバー基盤の OpenTofu 定義
- [workers/](workers/): フェイルオーバー・DDNS 用 Cloudflare Worker
- [docs/](docs/): 設計メモ，運用手順書，ハードウェア制約，緊急復旧手順

設計判断とモジュール構成の方針は [docs/architecture/design-notes.md](docs/architecture/design-notes.md) を参照．

機密情報はプライベートリポジトリ ([nix-config-private](https://github.com/t3u-tsu/nix-config-private))に分離し，Flake input として読み込む．マシン初期設定や初回認証ブートストラップは [docs/operations/adding-a-host.md](docs/operations/adding-a-host.md) を参照．

## クイックスタート

利用可能なホスト構成 ([lib/fleet.nix](lib/fleet.nix) で定義):

| 構成名 | 役割・対象環境 |
| :--- | :--- |
| `x1c7` | メインラップトップ (ThinkPad X1 Carbon Gen 7) |
| `BrokenPC` | 可搬ゲーミングノートPC (HP Victus 16-e1065AX) |
| `shosoin-tan`, `kagutsuchi-sama`, `komainu-kun` | タワーサーバークラスタ |
| `torii-chan-sbc-sd` / `torii-chan-sbc-hdd` | Orange Pi Zero 3 SBC 上のエッジ VPN ゲートウェイ (SD / HDD ブート) |
| `torii-chan-sbc-sd-installer` | SD カードインストーライメージ ([hosts/torii-chan-sbc/build-sd-image.ysh](hosts/torii-chan-sbc/build-sd-image.ysh)) |
| `torii-chan-gcp` | GCP 大阪オンデマンドフェイルオーバー VM |

ホスト構成とは別に，x86_64-linux 向けのレスキュー・プロビジョニング ISO を [nixos/images/rescue-iso.nix](nixos/images/rescue-iso.nix) で定義しており，`just hardware build-rescue-iso` または `nix build .#rescue-iso` でビルドする．

ローカルマシンへの設定適用:
```bash
sudo nixos-rebuild switch --flake .#BrokenPC
```

`nix develop` 内では [justfile](justfile) が同等の操作をラップする．`just diff` で変更のプレビュー，`just switch` / `just build` / `just system boot` が `nh os` を実行し，`just secret <recipe>` が暗号化シークレットを管理する．

Nebula 経由でのリモートサーバーへのデプロイ:
```bash
just deploy switch shosoin-tan
```

SBC (`torii-chan-sbc`)へのリモートデプロイ:
```bash
just deploy switch torii-chan-sbc-hdd
```

`just deploy <action> <host>` は許可ホストを明示的に限定し，`nixos-rebuild` に `--target-host`・`--sudo`・`--ask-sudo-password` を付与して実行する．`just deploy list` でデプロイ可能なホストを確認でき，メインチェックアウトからワークツリーの Flake をデプロイする場合は `--flake .worktrees/<topic>/main` を渡す．Nebula 経路が使えない場合は `--cf` を付けて Cloudflare Tunnel 経由でデプロイする (`just deploy <action> <host> --cf`)．

## CI/CD & 自動化

| ワークフロー | トリガー・内容 |
| :--- | :--- |
| [Nix Flake Check](.github/workflows/nix-check.yml) | 全ホストの評価，pre-commit リンター (`nixfmt`, `statix`, `ysh-check`, `shellcheck`, `ja-punctuation`, `no-em-dash`, `docs-check`)，YSH テスト (`just qa ysh-test`)，Worker の型生成・型検査・テスト (`pnpm run types`, `typecheck`, `test`)，`convco` による Conventional Commits 検証を実行する |
| [Scheduled Auto Update](.github/workflows/auto-update.yml) | 毎週日曜 12:00 JST に実行．nvfetcher による外部パッケージ追従，[flake.lock](flake.lock) と Worker 依存パッケージの更新，Worker の型生成・型検査・テスト，CI 検証を経て PR を作成・更新 |

## 参考文献

- https://github.com/ryan4yin/nix-config
- https://github.com/natsukium/dotfiles
- https://github.com/asa1984/dotfiles
- https://github.com/ms0503/dotfiles
- https://github.com/mkt3/dotfiles
