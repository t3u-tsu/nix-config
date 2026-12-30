---
name: nix-cache-optimization
description: 外部 Flake パッケージ導入時の follows 制約と，extra-substituters の priority 設定．外部 Flake 追加時やビルドキャッシュ未適用の調査時に参照する．
---

# Nix キャッシュ最適化

## Flake 入力の follows 制約

`ghostty` のような重いコンパイルを伴う外部 Flake パッケージは，`inputs.nixpkgs.follows = "nixpkgs";` でローカルの nixpkgs に追従させると，キャッシュ側のビルドとハッシュが一致せずバイナリキャッシュを取得できなくなる．

キャッシュのビルド済みバイナリを使用するには，パッケージ本来の依存 nixpkgs のまま評価させる．follows を外すと別バージョンの nixpkgs が評価空間に複製されてディスクを消費するため，`nix build --dry-run` 等でコンパイル負荷 (重い Zig/C コンパイルか軽量なラッパー構築か)を確認して判断する．

## extra-substituters の priority

キャッシュ URL には `?priority=` パラメータを付与し，公式キャッシュ (`cache.nixos.org`, priority `40`) より低い優先度 (数値が大きい) とする．[nixos/base/nix.nix](../../../nixos/base/nix.nix) は `extra-substituters` を設定しないため，サーバーは NixOS 既定の `cache.nixos.org` のみを使う．サードパーティのキャッシュは [nixos/profiles/desktop/default.nix](../../../nixos/profiles/desktop/default.nix) で設定する．

| priority | キャッシュ区分 | 対象キャッシュ |
| :--- | :--- | :--- |
| `41` | コミュニティ枠 (公式キャッシュの直後) | `nix-community` (`nix-community.cachix.org`) |
| `42` | AI エージェント・ツール枠 | `llm-agents.nix` (`cache.numtide.com`) |
| `45` | 特定用途枠 | `ezkea` (`ezkea.cachix.org`, aagl ゲームランチャー) |
| `46` | 特定用途枠 | `wvhulle` (`wvhulle.cachix.org`, bootvine) |
| `50` | 個別ツール枠 | `noctalia` (`noctalia.cachix.org`) |

`extra-substituters` と `extra-trusted-public-keys` のリスト順序は完全に一致させる．デスクトップ専用キャッシュは [nixos/profiles/desktop/default.nix](../../../nixos/profiles/desktop/default.nix) で設定し，外部 Flake の `nixConfig` (`nix.settings = <flake>.nixConfig;`)は参照しない．substituter URL と trusted-public-keys を同じファイルに明示し，優先度と順序を揃える．
