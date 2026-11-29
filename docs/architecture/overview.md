# リポジトリ全体アーキテクチャ

Flake 定義，共通モジュール，ホスト固有定義，秘密情報，運用スクリプトの各レイヤ構成と，`nixosConfigurations` の評価フロー．

## 1. レイヤ構成

| レイヤ / ディレクトリ | 役割と責務 |
| :--- | :--- |
| `flake/` | flake-parts サブモジュール群 (`hosts`, `overlays`, `packages`, `dev`)．Flake エントリポイントの分割． |
| [pkgs/](../../pkgs/) | カスタム Nix パッケージ (`pkgs/by-name/<接頭辞>/<name>/package.nix`)． |
| [lib/](../../lib/) | `mkSystem` ヘルパー関数，共通カラーパレット (`palette.nix`)，agenix マスター識別子 (`agenix.nix`)，および Nebula ノード台帳 (`nebula-fleet.nix`)． |
| [nixos/](../../nixos/) | 全ホスト共有の NixOS システムモジュール群 (基盤，セキュリティ，ネットワーク，各種サービス)． |
| [home/](../../home/) | Home Manager モジュール群 (シェル，CLI ツール，GUI アプリケーション，デスクトップ環境)． |
| [hosts/](../../hosts/) | 各マシン固有のハードウェア定義，ローカルサービス，プラットフォーム固有パッチ． |
| [secrets/](../../secrets/) | agenix-rekey で暗号化された秘密情報 (マスターおよびホスト・ユーザー別再暗号化シークレット)． |
| [scripts/](../../scripts/) | クラスタ運用・保守スクリプト (シークレット管理，Nebula 証明書運用，ハードウェア復旧，ドキュメント検査等)． |
| [terraform/](../../terraform/) | クラウドフェイルオーバー基盤の OpenTofu 定義． |
| [workers/](../../workers/) | Cloudflare Workers による死活監視・DDNS・自動フェイルオーバー定義． |
| `docs/` | システム全体の設計仕様，運用手順書，ハードウェア解説，障害復旧手順． |

---

## 2. モジュール読み込み・評価フロー

```text
flake.nix
 ├─ imports: flake/overlays.nix, flake/hosts.nix,
 │           flake/packages.nix, flake/dev.nix
 │
 ├─ flake/overlays.nix → flake.overlays.default (unstable, ubootOrangePiZero3, writeYsh 等)
 ├─ flake/hosts.nix    → ホスト台帳 (fleet attrset) から nixosConfigurations を生成
 ├─ flake/packages.nix → カスタムビルド成果物 (packages.${system})
 ├─ flake/dev.nix      → git-hooks の pre-commit hooks と devShells
 │
 └─ lib/default.nix: mkSystem { name, system, username, profile, extraModules }
      └─ nixpkgs.lib.nixosSystem {
           specialArgs = { inputs };        # 全モジュールから inputs を直接参照可能
           modules = [
             { my.user.name = username; }
             agenix / agenix-rekey / home-manager / nix-index-database のモジュール
             home-manager 共通設定 (sharedModules: nix-index, agenix, agenix-rekey)
             nixpkgs.overlays
             ../home                         # Home Manager 共通設定 (shell, programs, agenix)
             ../nixos                        # システム共通モジュール群 (基盤，セキュリティ，サービス等)
             ../nixos/profiles/${profile}    # プロファイル (desktop, tower-server, gateway 等)
             ../hosts/${name}/default.nix    # ホスト固有エントリ
           ] ++ extraModules;                # ホスト固有の追加モジュール (例: sbc.nix)
         }
```

> [!NOTE]
> 外部モジュール (`nix-minecraft`, `noctalia-greeter`, `zen-browser`, `noctalia` 等) および外部オーバーレイ (`nur`, `nix-minecraft`, `llama-cpp`, `aagl`) は，利用先のモジュール (`nixos/services/` や `home/desktop/`) で直接インポート・適用し，スコープを局所化する．

---

## 3. ホストからモジュールへの展開

```text
mkSystem によるモジュール合成
 ├─ home/                     # Home Manager 共通設定 (shell, programs, agenix)
 │
 ├─ nixos/                    # システム共通モジュール群 (直接注入)
 │   ├─ base, security (agenix), dev-tools, environment, hardware
 │   └─ networking, services, virtualisation
 │
 ├─ nixos/profiles/<profile>/ # ロール別ベースライン設定
 │   ├─ desktop/              # GUI環境 (niri, greetd, fonts, gaming), home/desktop
 │   ├─ tower-server/         # 常時稼働サーバー共通基盤 (boot, security, ssh)
 │   └─ gateway/              # ルータ・ゲートウェイロール (torii-chan)
 │                             # (sbc/ は profile ではなく hosts/torii-chan/sbc.nix が import する制約レイヤー)
 │
 ├─ hosts/<name>/default.nix  # ホスト固有定義
 │   ├─ ./hardware.nix        # ハードウェア固有設定 (fileSystems, swap，カーネル)
 │   └─ ./services/           # ホスト固有サービス (該当する場合)
 │
 └─ extraModules              # ホスト固有の追加モジュール (例: sbc.nix, fs-hdd.nix)
```

---

## 4. モジュール評価順序と優先度制御

### 4.1 構成モジュールの注入順序
`modules` リストは `../home` → `../nixos` → `profile` → `hosts/<name>/default.nix` → `extraModules` の順序で合成する．

### 4.2 優先度制御
スカラー値オプションの競合時はエラーとなる．プロファイル側の初期値には `lib.mkDefault` (優先度 1000)，ホストやモジュールからの強制適用には `lib.mkForce` (優先度 50) を使用する．

### 4.3 コレクション型オプションの結合
`environment.systemPackages` などのリスト型や属性セット型オプションは，モジュール間で自動的にマージ・結合される．

---

## 関連ドキュメント
- [目次 (設計・運用ドキュメント)](../README.md) — 設計・運用ドキュメント一覧
- [ネットワークアーキテクチャ](network-topology.md) — ネットワーク構成とメッシュ VPN 仕様
- [Flake とモジュール設計原則](flake-and-modules.md) — Flake 出力構造とモジュール分離原則
- [新規ホスト追加手順](../operations/adding-a-host.md) — 新規ハードウェア・ノード追加時の詳細手順
