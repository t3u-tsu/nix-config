# Flake とモジュール設計原則

Flake のモジュール構成，`mkSystem` ビルダーの仕組み，およびカスタムオプション (`my.*`) の命名規則・設計原則を定義する．

## 1. Flake 構成と分割 (`flake/`)

[flake.nix](../../flake.nix) は [flake-parts](https://github.com/hercules-ci/flake-parts) を採用し，責務ごとにサブモジュールを分割して読み込む．

- [flake/hosts.nix](../../flake/hosts.nix): ホスト台帳 (`fleet` attrset) から各ホストの `nixosConfigurations` を生成する．[flake/hosts.nix](../../flake/hosts.nix) と [flake/packages.nix](../../flake/packages.nix) は `import ../lib` の戻り値を `mkLib` として束縛する．
- [flake/overlays.nix](../../flake/overlays.nix): 全ホスト共通の nixpkgs オーバーレイ群 (`unstable`, `ubootOrangePiZero3`, 32-bit PipeWire 回避策) と，YSH スクリプト生成関数 (`writeYsh`, `writeYshBin`, `writeYshApplication`) を定義する．`pkgs/by-name/` のカスタムパッケージ (`cups-brother-dcp750cn`, `brscan2` 等) もここで `callPackage` し `pkgs.<name>` として公開する．外部オーバーレイ (`nur`, `nix-minecraft`, `llama-cpp`, `aagl`) は利用先のモジュールで局所的に適用する．
- [flake/packages.nix](../../flake/packages.nix): カスタムビルド成果物を `packages.${system}` に公開する．
- [flake/dev.nix](../../flake/dev.nix): pre-commit hooks (`git-hooks.nix`) および開発シェル (`devShells`) を提供する．

---

## 2. システムビルダー (`mkSystem`)

全ホストは [lib/default.nix](../../lib/default.nix) に定義された `mkSystem` 関数を経由してインスタンス化する．

```nix
mkSystem {
  name = "hostname";              # ホスト名 (必須)
  system = "x86_64-linux";        # アーキテクチャ (必須: x86_64-linux / aarch64-linux)
  username = "t3u";               # プライマリユーザー名 (任意，既定値: "t3u")
  profile = "desktop";            # プロファイル名 (必須: desktop / tower-server / gateway)
  extraModules = [ ... ];         # ホスト固有の追加モジュール (任意)
}
```

`mkSystem` の呼び出しは [flake/hosts.nix](../../flake/hosts.nix) が担う．各ホストは `fleet` attrset に 1 エントリとして登録し，エントリは `system` (アーキテクチャ) と `profile`，任意の `extraModules` を持つ．`username` は省略時に `t3u` となる．

```nix
fleet = {
  x1c7 = {
    system = "x86_64-linux";
    profile = "desktop";
  };
  torii-chan = {
    profile = "gateway";
    variants = {
      hdd = {
        system = "aarch64-linux";
        extraModules = [
          ../hosts/torii-chan/sbc.nix
          ../hosts/torii-chan/fs-hdd.nix
        ];
      };
      sd = {
        system = "aarch64-linux";
        extraModules = [
          ../hosts/torii-chan/sbc.nix
          ../hosts/torii-chan/fs-sd.nix
        ];
      };
    };
  };
};
```

同一ロールを複数の起動媒体・プラットフォームで運用するホストは，`variants` に各媒体を列挙する．`mkHostConfigs` は各 variant を `<name>-<variant>` という名前の `nixosConfiguration` に展開する．variant 側の `system` などのスカラー値はホスト直下の値を上書きし，`extraModules` だけは `(host.extraModules or []) ++ (variant.extraModules or [])` としてホスト直下のリストに追記する ([flake/hosts.nix](../../flake/hosts.nix))．`variants` を持たないホストは `<name>` という名前で 1 つの `nixosConfiguration` になる．

### 2.1 自動注入される共通機能
- `specialArgs.inputs` による全モジュールからの `inputs.<name>` 直接参照
- `agenix-rekey`，`agenix`，および `home-manager` の基盤統合
- Home Manager 共通設定 ([home/](../../home/default.nix)) の全ホスト注入
- プロファイル (`nixos/profiles/${profile}`) のホスト個別設定直前への自動配置
- `nixpkgs.overlays` の全ホスト適用

---

## 3. カスタムオプション (`my.*`) の命名規則

設定のモジュール性と関心の分離を保つため，独自オプションに `my.` プレフィックスを付与する．

| オプション階層 | 配置場所 | 役割と具体例 |
| :--- | :--- | :--- |
| `my.user.name` | [nixos/base/user.nix](../../nixos/base/user.nix) | プライマリユーザー名の定義 (全モジュールで参照) |
| `my.base.<name>` | `nixos/base/` | OS 基本設定 (例: `my.base.i18n`) |
| `my.dev-tools.<name>` | `nixos/dev-tools/` | 開発用ハードウェア・システム設定 (例: `my.dev-tools.enable`) |
| `my.networking.<name>` | `nixos/networking/` | ネットワークおよびメッシュ機能 (例: `my.networking.nebula`) |
| `my.services.<name>` | `nixos/services/` | システムレベルの共有サービス (例: `my.services.minecraft`, `my.services.gateway`, `my.services.llama`) |
| `my.packages.<category>` | `nixos/environment/` | 目的別の共通パッケージ群 (例: `my.packages.core`, `my.packages.network-tools`) |
| `my.hardware.<name>` | `nixos/hardware/` | ハードウェア機能の抽象化 (例: `my.hardware.nvidia`, `my.hardware.pc-tools`) |
| `my.virtualisation.<name>` | `nixos/virtualisation/` | コンテナおよび軽量 VM 基盤 (例: `my.virtualisation.distrobox`, `my.virtualisation.microvm`) |
| `my.installer.<name>` | [hosts/torii-chan/installer-common.nix](../../hosts/torii-chan/installer-common.nix) | ブートストラップインストーラ共通設定 (例: `my.installer.enable`, `my.installer.hostName`) |
| `my.home.desktop.<category>.<name>` | `home/desktop/` | デスクトップ環境のユーザー設定 (例: `my.home.desktop.dev-tools.ghostty`) |

### 3.1 オプション設計の原則
- 大半のモジュールは `enable = mkEnableOption "..."` を持ち，明示的に有効化 (`true`) しない限り適用されない (既定で無効)．例外として `my.base.i18n.enable` ([nixos/base/i18n.nix](../../nixos/base/i18n.nix)) と `my.packages.*.enable` ([nixos/environment/default.nix](../../nixos/environment/default.nix)) は `default = true` を指定し，無効化する場合のみ `false` を明示する (既定で有効)．
- サービス有効化に必要なファイアウォール開放，ユーザー作成，シークレット設定，systemd ユニット定義は当該モジュール内で完結させる (自己完結性)．
- statix の規約に従い，同一属性セットは 1 つのブロックで定義してトップレベルキーを集約する．

---

## 4. パッケージ導入方式の選定基準

優先度順に選定する:

1. 標準リポジトリ (nixpkgs stable / unstable) にパッケージが存在する場合に最優先で採用する (`pkgs.<name>` または `pkgs.unstable.<name>`)．
2. nixpkgs に存在しない，または最新リリースの追従が必要な単体バイナリや Git リポジトリには nvfetcher (`_sources/`) を採用し，日次自動更新ワークフロー (`auto-update.yml`) でハッシュ値を更新する．
3. 上流プロジェクトが Flake として NixOS モジュールやオーバーレイを提供している場合は Flake inputs ([flake.nix](../../flake.nix)) を採用する (例: `noctalia`, `nix-minecraft`, `llm-agents`)．コンパイル負荷の高い外部 Flake パッケージは，`follows = "nixpkgs"` によるバイナリキャッシュ不整合と nixpkgs インスタンス複製のトレードオフを考慮して判断し，[nixos/base/nix.nix](../../nixos/base/nix.nix) の `extra-substituters` (`noctalia.cachix.org?priority=30`, `nix-community.cachix.org?priority=41`, `cache.numtide.com?priority=42`, `ezkea.cachix.org?priority=45`) で優先度を一元管理する (詳細は `nix-cache-optimization` スキル参照)．

---

## 関連ドキュメント
- [目次 (設計・運用ドキュメント)](../README.md) — 設計・運用ドキュメント一覧
- [リポジトリ全体アーキテクチャ](overview.md) — リポジトリの全体構成と設計方針
- [モジュール配置ガイド](../../.agents/skills/editing-guide/SKILL.md) — パッケージ・モジュール配置と設計原則
- [新規ホスト追加手順](../operations/adding-a-host.md) — 新規ハードウェア・ノード追加時の詳細手順
- [日常保守 & ライフサイクル管理](../operations/maintenance.md) — 自動更新・GC・カーネル更新手順
