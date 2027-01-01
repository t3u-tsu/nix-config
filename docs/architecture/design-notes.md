# 設計メモ

コードだけでは理由が分かりにくい設計ルールをまとめる．

## オプションの優先度制御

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
# hosts/torii-chan-sbc/sd-installer.nix
my.services.emergencySsh.enable = lib.mkForce false;
```

## `variants` による起動媒体・プラットフォームの切替

- [lib/fleet.nix](../../lib/fleet.nix) の `hosts` に `variants` を定義すると (`torii-chan-sbc` の `sd-installer`, `hdd`, `sd`)，[flake/hosts.nix](../../flake/hosts.nix) の `mkHostConfigs` が `<hostname>-<variant>` の `nixosConfiguration` を生成する．
- `system` 等の単一属性は媒体・プラットフォームごとに 1 つに決まるため variant 側で上書きし，`extraModules` は `(host.extraModules or []) ++ (variant.extraModules or [])` で追記する．
- `torii-chan-sbc` の variants は SBC 起動媒体 (`sd-installer`, `hdd`, `sd`) のみを扱うため，共通の SBC 制約は [hosts/torii-chan-sbc/default.nix](../../hosts/torii-chan-sbc/default.nix) に置き，各 variant の `extraModules` にはファイルシステム差分 ([fs-hdd.nix](../../hosts/torii-chan-sbc/fs-hdd.nix), [fs-sd.nix](../../hosts/torii-chan-sbc/fs-sd.nix)) のみを渡す．非 SBC の `torii-chan-gcp` は [hosts/torii-chan-gcp/default.nix](../../hosts/torii-chan-gcp/default.nix) の独立ホストとして管理する．
- [nixos/profiles/sbc/default.nix](../../nixos/profiles/sbc/default.nix) は `fleet` の `profile` には指定せず，[hosts/torii-chan-sbc/default.nix](../../hosts/torii-chan-sbc/default.nix) から制約モジュールとして import する．ハードウェア制約をロール (`gateway` 等) と分離し，プロファイルの組み合わせ増加を防ぐためである．

## 外部オーバーレイの局所適用と独自パッケージ

- 外部オーバーレイ (`nur`, `nix-minecraft`, `llama-cpp`, `aagl`) と外部モジュール (`nix-minecraft`, `noctalia`, `zen-browser` 等) は [flake/overlays.nix](../../flake/overlays.nix) にまとめず，利用先のモジュール (`nixos/services/`, `home/desktop/`) で適用する．使わないホストへの評価コスト・再ビルド・パッケージ衝突の波及を防ぐ．
- [flake/overlays.nix](../../flake/overlays.nix) には全ホスト共通のものだけを置く (`unstable` 参照，`inputs.nur-packages.overlays.default` と `inputs.nur-packages.overlays.ysh-writers`)．YSH 生成関数 `writeYsh`, `writeYshBin`, `writeYshApplication`, `toYshString` は `ysh-writers` オーバーレイが提供する．
- 再利用可能な独自パッケージ (`brscan2`, `cups-brother-dcp750cn`, `intuos3-pad-remap`, `niri-tablet-output` 等) とモジュール (`brscan2`, `intuos3-pad-remap`) は `github:t3u-tsu/nur-packages` へ移し，`inputs.nur-packages` から提供する．パッケージは `overlays.default` 経由で `pkgs.<name>` として参照し，モジュールは `inputs.nur-packages.nixosModules.*` / `homeModules.*` を import する．
- ホスト内部専用のパッケージ (`torii-agent` 等) は管理元モジュール配下 (例: `nixos/services/gateway/torii-agent/`) に置き，`pkgs.callPackage` で読み込む．トップレベルの `pkgs/` は置かない．

## `my.*` オプションの構造

- 命名は `my.` プレフィックスを付け，第 2 階層を配置ディレクトリと一致させる (`my.services.<name>` は `nixos/services/<name>/`，`my.networking.<name>` は `nixos/networking/`)．共通ユーザー名は `my.user.name` ([nixos/base/user.nix](../../nixos/base/user.nix)) に集約し，各モジュールでハードコードしない．
- 既定値は原則 `mkEnableOption` (既定 `false`) とし，ホストが使う機能だけを足す．全ホスト共通の基盤設定 (`my.base.i18n.enable` ([nixos/base/i18n.nix](../../nixos/base/i18n.nix))，`my.packages.*.enable` ([nixos/environment/default.nix](../../nixos/environment/default.nix))) のみ `default = true` とし，不要なホストが `false` を明示する．
- サービスモジュールはファイアウォール開放，ユーザー作成，シークレット参照，systemd ユニットを 1 つに収めて自己完結させる．ホスト側はプロファイル選択と `enable = true` だけを書く．
- `mkSystem` ([lib/default.nix](../../lib/default.nix)) が `specialArgs` で全モジュールへ `inputs` を渡すため，各モジュールは `inputs.<name>` を直接参照する．

## Home Manager の全ホスト共通注入

`mkSystem` はサーバーを含む全ホストへ [home/default.nix](../../home/default.nix) の共通設定 (シェル，CLI ツール，agenix) を注入する．どのホストでも同じ CLI 環境を維持でき，サーバー専用の構成管理も不要になる．ユーザー SSH 鍵で復号する `secrets/rekeyed/home/` (Git 署名鍵等) もこの注入で動作する．

## [lib/fleet.nix](../../lib/fleet.nix) によるフリート台帳の一元管理

ビルド対象，Nebula ノード情報，デプロイ対象を純粋な Nix 式である [lib/fleet.nix](../../lib/fleet.nix) へ集約する．外部 flake 入力に依存しないため，NixOS 評価とシェルスクリプト (`nix eval --json --file lib/fleet.nix <attr>`) の双方が同一の定義を直接参照できる．新規ホストの登録は 1 か所で完結する ([新規ホスト追加手順](../operations/adding-a-host.md))．

| 属性 | 参照元 | 役割 |
| :--- | :--- | :--- |
| `hosts` | [flake/hosts.nix](../../flake/hosts.nix) | ビルド対象 (`nixosConfigurations`) と `variants` の定義 |
| `nebula` | [nixos/networking/nebula.nix](../../nixos/networking/nebula.nix), [nixos/services/gateway/firewall.nix](../../nixos/services/gateway/firewall.nix), [scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh) | Nebula サブネットおよび参加ノード台帳 (`nodes` / `fleet`) |
| `deploy` | [scripts/deploy/deploy.ysh](../../scripts/deploy/deploy.ysh) | デプロイ対象と実行順 (`order` / `targets`) |

`nebula` は参加ノードの `block`・`octet` から IP を導出し，第 3 オクテットの役割ブロック (64..127)，IP 重複，`allowedNebulaGroups` 外のグループ，Lighthouse の `endpoint` 欠落を評価時に検査する．CA 証明書は `-groups` を付けずに発行するため，新しいグループは `allowedNebulaGroups` に追加し，対象ノードの証明書だけを既存 CA で再署名すれば CA 全体の再発行なしに導入できる．

## ベースハードニングと監査ログ

全ホストへ [nixos/base/default.nix](../../nixos/base/default.nix) 経由で [nixos/base/hardening.nix](../../nixos/base/hardening.nix) を適用し，sysctl によるカーネル制限と sudo 制限に加えて，`security.auditd.enable = true` と `security.audit.enable = true` で Linux カーネル監査を有効化する．監査ルールはアーキテクチャ非依存の watch ルールである．全ホストで `/etc/ssh/ssh_host_ed25519_key` を，`services.openssh.enable = true` のホストではさらに `services.openssh.hostKeys` の全鍵を監視し，いずれも `rwa` (読み取り・書き込み・属性変更) を記録する．`services.openssh.enable = true` のホストの `/etc/ssh/sshd_config`，全ホストの `/etc/sudoers`，`/etc/passwd`・`/etc/shadow`・`/etc/group` への変更も記録し，`/etc/sudoers.d` は対象外とする．

監査ログのローテーションは合計約 32 MiB で上限を設け，ディスクを圧迫しない範囲で証跡を保持する．調査は `ausearch -k <key>` でキーを指定して実行する．

## 関連ドキュメント

- [目次](../README.md): 設計・運用ドキュメント一覧
- [ネットワーク構成](network.md): IP/ドメイン割り当て台帳とフェイルオーバー設計
- [新規ホスト追加手順](../operations/adding-a-host.md): 新規ノード追加の実行手順
