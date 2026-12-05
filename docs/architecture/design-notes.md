# 設計メモ

コードだけでは理由が分かりにくい設計ルールをまとめる．ディレクトリの層構成と評価フローは [docs/README.md](../README.md) を参照する．

| 領域 | 方針 | 理由 |
| :--- | :--- | :--- |
| 優先度制御 | プロファイルは `mkDefault`，ホストの強制上書きは `mkForce` | 既定値と最終決定権を分け，意図しない競合をビルドエラーで止める |
| `variants` 展開 | 個別属性は上書き，`extraModules` は追記，`sbc` は分離 | 媒体ごとの差分だけを書き，ロールとハードウェア制約を切り離す |
| 外部依存の適用 | 外部オーバーレイ・モジュールは利用先で局所適用する | 使わないホストの再ビルドとパッケージ衝突の波及を防ぐ |
| `my.*` オプション | ディレクトリ名と一致させ，原則 `false`・サービス内で自己完結 | 定義場所の迷いをなくし，ホスト定義をロール宣言だけに絞る |
| Home Manager | サーバーを含む全ホストへ共通設定を注入する | 全ホストで同じ CLI 環境と `agenix` 復号を動かす |
| 台帳の分離 | ビルド定義 (`fleet`) と Nebula 台帳 (`nodes`) を分ける | Nix 評価対象と運用スクリプトの依存を切り離す |

## 1. オプションの優先度制御

NixOS は単一値 (真偽値・文字列・数値など) のオプションへ複数の層から素の代入をすると評価エラーで止まる．層ごとに優先度を使い分ける．

| 対象・記述箇所 | 指定 | 意図 |
| :--- | :--- | :--- |
| プロファイル ([nixos/profiles/](../../nixos/profiles/)) | `lib.mkDefault` (1000) | ホストから上書きしてよい既定値 |
| ホスト定義 ([hosts/](../../hosts/))・強制適用 | `lib.mkForce` (50) | プロファイルの値に関わらず固定する |
| 素の代入 | 指定なし (100) | 意図しない重複をビルドエラーで止める |
| リスト・属性セット (`environment.systemPackages` 等) | 追記のみ (`mkForce` 不可) | 自動マージで安全に合成する |

```nix
# nixos/profiles/tower-server/default.nix
my.services.emergencySsh.enable = lib.mkDefault true;
# hosts/torii-chan/installer-common.nix
my.services.emergencySsh.enable = lib.mkForce false;
```

## 2. `variants` による起動媒体の切替

- [flake/hosts.nix](../../flake/hosts.nix) の `fleet` に `variants` を定義すると (`torii-chan` の HDD / SD ブート等)，`mkHostConfigs` が `<hostname>-<variant>` の `nixosConfiguration` を生成する．
- `system` 等の単一属性は媒体ごとに 1 つに決まるため variant 側で上書きする．`extraModules` は `(host.extraModules or []) ++ (variant.extraModules or [])` で追記し，共通制約 ([hosts/torii-chan/sbc.nix](../../hosts/torii-chan/sbc.nix)) をホスト直下に，各 variant にはファイルシステム差分 ([fs-hdd.nix](../../hosts/torii-chan/fs-hdd.nix), [fs-sd.nix](../../hosts/torii-chan/fs-sd.nix)) だけを書く．
- `sbc` は `nixos/profiles/` に置かず制約モジュールとして import する．ハードウェア制約をロール (プロファイル) と分離し，プロファイルの組み合わせ増加を防ぐ．

## 3. 外部オーバーレイの局所適用と `pkgs/by-name`

- 外部オーバーレイ (`nur`, `nix-minecraft`, `llama-cpp`, `aagl`) と外部モジュール (`nix-minecraft`, `noctalia`, `zen-browser` 等) は [flake/overlays.nix](../../flake/overlays.nix) にまとめず，利用先のモジュール (`nixos/services/`, `home/desktop/`) で適用する．使わないホストへの評価コスト・再ビルド・パッケージ衝突の波及を防ぐ．
- [flake/overlays.nix](../../flake/overlays.nix) には全ホスト共通のものだけを置く (`unstable` 参照，`ubootOrangePiZero3`，YSH 生成関数 `writeYsh`, `writeYshBin`, `writeYshApplication`)．
- `pkgs/by-name/` の独自パッケージ (`cups-brother-dcp750cn`, `brscan2` 等) は `packages.${system}` ではなくオーバーレイで `callPackage` して `pkgs.<name>` として公開する．モジュールが `inputs.self.packages` に依存せず通常の `pkgs.<name>` で参照できる．

## 4. `my.*` オプションの構造

- 命名は `my.` プレフィックスを付け，第 2 階層を配置ディレクトリと一致させる (`my.services.<name>` は `nixos/services/<name>/`，`my.networking.<name>` は `nixos/networking/`)．共通ユーザー名は `my.user.name` ([nixos/base/user.nix](../../nixos/base/user.nix)) に集約し，各モジュールでハードコードしない．
- 既定値は原則 `mkEnableOption` (既定 `false`) とし，ホストが使う機能だけを足す．全ホスト共通の基盤設定 (`my.base.i18n.enable` ([nixos/base/i18n.nix](../../nixos/base/i18n.nix))，`my.packages.*.enable` ([nixos/environment/default.nix](../../nixos/environment/default.nix))) のみ `default = true` とし，不要なホストが `false` を明示する．
- サービスモジュールはファイアウォール開放，ユーザー作成，シークレット参照，systemd ユニットを 1 つに収めて自己完結させる．ホスト側はプロファイル選択と `enable = true` だけを書く．
- `mkSystem` ([lib/default.nix](../../lib/default.nix)) が `specialArgs` で全モジュールへ `inputs` を渡すため，各モジュールは `inputs.<name>` を直接参照する．

## 5. Home Manager の全ホスト共通注入

`mkSystem` はサーバーを含む全ホストへ [home/default.nix](../../home/default.nix) の共通設定 (シェル，CLI ツール，agenix) を注入する．どのホストでも同じ CLI 環境を維持でき，サーバー専用の構成管理も不要になる．ユーザー SSH 鍵で復号する `secrets/rekeyed/home/` (Git 署名鍵等) もこの注入で動作する．

## 6. `fleet` と `nodes` 台帳の分離

ビルド対象とネットワーク台帳を 2 ファイルに分け，Nix 評価対象へシェルスクリプトの依存を持ち込まない．新規ホストは両方に登録する ([新規ホスト追加手順](../operations/adding-a-host.md))．

| 台帳 | 定義ファイル | 参照元 | 役割 |
| :--- | :--- | :--- | :--- |
| `fleet` | [flake/hosts.nix](../../flake/hosts.nix) | Nix のみ | ビルド対象 (`nixosConfigurations`) の定義 |
| `nodes` | [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix) | [nixos/networking/nebula.nix](../../nixos/networking/nebula.nix), [scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh) | Nebula 参加ノードの台帳 (`fleet.ysh` が JSON として読む) |

## 関連ドキュメント

- [目次](../README.md): 設計・運用ドキュメント一覧
- [ネットワーク構成](network.md): IP/ドメイン割り当て台帳とフェイルオーバー設計
- [新規ホスト追加手順](../operations/adding-a-host.md): 新規ノード追加の実行手順
