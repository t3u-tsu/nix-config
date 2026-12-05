# 設計メモ

モジュール合成と優先度制御，variants 展開，外部依存の適用範囲，`my.*` オプションの構造など，コードだけでは意図を読み取れない設計判断の記録．ディレクトリの層構成と評価フローの一覧は [docs/README.md](../README.md) を参照する．

---

## 1. スカラー値の競合と優先度制御

NixOS のモジュール合成では，スカラー値オプションへ複数の層が値を定義すると評価がエラーで停止する．

プロファイル ([nixos/profiles/](../../nixos/profiles/)) の初期値には `lib.mkDefault` (優先度 1000) を，ホスト定義 ([hosts/](../../hosts/)) やモジュールからの強制適用には `lib.mkForce` (優先度 50) を使う．この運用により「プロファイルは既定値，ホストが最終決定権を持つ」という層間契約が Nix 評価器自身に強制される．優先度を付けない素の代入は層間で値がぶつかった時点でビルドを止めるため，黙って片方の定義が採用されて動作が変わる事故を防ぐ．

プロファイル側の記述者は「この値はホストが上書きしてよい初期値」を `mkDefault` で表明し，ホスト側の記述者は「プロファイルの値に関わらずこの値に固定する」を `mkForce` で表明する．よって，レビューでは優先度関数の有無自体が設計意図の伝達手段になる．

```nix
# nixos/profiles/tower-server/default.nix — 既定値
my.services.emergencySsh.enable = lib.mkDefault true;

# hosts/torii-chan/installer-common.nix — ホスト固有の強制値
my.services.emergencySsh.enable = lib.mkForce false;
```

`environment.systemPackages` 等のリスト型・属性セット型オプションは定義間で自動マージされる．パッケージ集合の追記は競合を生まないため，`mkForce` での上書きは避け，追記のみで組み立てる．

---

## 2. variants による起動媒体の切替

`torii-chan` は HDD ブートと SD ブートの 2 体系で同一ロールを運用する．[flake/hosts.nix](../../flake/hosts.nix) の `fleet` ではこの種のホストを `variants` attrset に列挙し，`mkHostConfigs` が各 variant を `<hostname>-<variant>` 構成名の `nixosConfiguration` に展開する．

variant 側の `system` 等のスカラー値はホスト直下の値を上書きし，`extraModules` だけは `(host.extraModules or []) ++ (variant.extraModules or [])` として追記される．上書きと追記の使い分けの理由は次のとおりである．

- `system` は媒体ごとに値が確定するため上書きで十分であり，ホスト直下に書いた値が variant で別の値を取ることは無い．
- `extraModules` は制約レイヤーの共有に使う．共通制約 ([hosts/torii-chan/sbc.nix](../../hosts/torii-chan/sbc.nix)) をホスト直下に置き，各 variant にはファイルシステム差分 ([fs-hdd.nix](../../hosts/torii-chan/fs-hdd.nix), [fs-sd.nix](../../hosts/torii-chan/fs-sd.nix)) のみを書くことで，制約の重複記述を排除する．

`sbc` を `nixos/profiles/` ではなく制約レイヤーが import する構成は，SBC のハードウェア制約をロール (プロファイル) と直交させるためである．仮に `sbc` をプロファイルにすると，「サーバーだが SBC ではない」「SBC だがゲートウェイではない」という組合せをプロファイルの増分で表現することになり，ロールとハードウェア制約の組み合わせ爆発を招く．

---

## 3. 外部モジュールとオーバーレイの局所適用

外部オーバーレイ (`nur`, `nix-minecraft`, `llama-cpp`, `aagl`) と外部モジュール (`nix-minecraft`, `noctalia`, `zen-browser` 等) は，[flake/overlays.nix](../../flake/overlays.nix) に集約せず，利用先のモジュール (`nixos/services/`, `home/desktop/`) で import・適用する．

オーバーレイは nixpkgs インスタンス全体へ影響する．中央集約すると，当該パッケージを使わないホストや Home Manager まで評価コストと再ビルド範囲を負担し，オーバーレイ同士のパッケージ衝突も全ホストへ波及する．利用先での局所適用により，影響範囲を当該モジュールを有効化したホストへ閉じる．

`flake/overlays.nix` には全ホストが等しく必要なものだけを置く．`unstable` チャネルの固定参照，SBC 用 U-Boot の差し替え (`ubootOrangePiZero3`)，そして YSH スクリプト生成関数 (`writeYsh`, `writeYshBin`, `writeYshApplication`) である．運用スクリプトを YSH で書く規約 (AGENTS.md) に対し，`writeYsh*` は Nix から直接実行可能形式へ変換する経路を与える．

`pkgs/by-name/` のカスタムパッケージ (`cups-brother-dcp750cn`, `brscan2` 等) は `packages.${system}` 出力ではなくオーバーレイ内で `callPackage` して `pkgs.<name>` として公開する．システムモジュールは `pkgs` 集合からパッケージを参照するため，`packages` 出力の参照には `inputs.self.packages` の経路が必要となり，モジュールの記述が flake 構造へ結合してしまう．オーバーレイ経由ならモジュールは通常の `pkgs.<name>` だけで済む．

---

## 4. `my.*` オプションの構造

独自オプションに `my.` プレフィックスを付け，第 2 階層を配置ディレクトリに一致させる (`my.services.<name>` は `nixos/services/<name>/`，`my.networking.<name>` は `nixos/networking/`)．オプション名から定義ファイルの位置が一意に定まるため，検索の手間と設定箇所の迷いが消える．ホストを跨ぐ値は `my.user.name` ([nixos/base/user.nix](../../nixos/base/user.nix)) に集約し，各モジュールはこれを参照してユーザー名をハードコードしない．

モジュールは原則 `mkEnableOption` により既定で無効とする．例外は `my.base.i18n.enable` ([nixos/base/i18n.nix](../../nixos/base/i18n.nix)) と `my.packages.*.enable` ([nixos/environment/default.nix](../../nixos/environment/default.nix)) の `default = true` であり，全ホストが必要とする基盤設定は無効化する側が `false` を明示する．有効化が既定・無効化が例外という向きを揃えることで，「ホストが何を使わないか」を列挙する管理から「ホストが何を足すか」を宣言する管理へ統一する．

サービスモジュールは自己完結させる．有効化に必要なファイアウォール開放，ユーザー作成，シークレット参照，systemd ユニットをすべて当該モジュール内に置き，ホスト側の記述はプロファイル選択と `enable = true` に絞る．これによりサービス追加の影響が単一ファイルに閉じ，ホスト定義はロールの宣言のみを持つ．

`mkSystem` ([lib/default.nix](../../lib/default.nix)) は `specialArgs` 経由で `inputs` を全モジュールへ注入する．モジュールは flake 層の関数を経由せず `inputs.<name>` を直接参照するため，依存の伝播経路をモジュール毎に書く必要がない．

---

## 5. Home Manager 共通設定の全ホスト注入

`mkSystem` はサーバーホストを含む全ホストへ [home/](../../home/default.nix) の共通設定 (シェル，CLI ツール，agenix) を注入する．どのホストへログインしても同一のシェルとツール構成で作業するためであり，サーバーホストだけ GUI 省略のために別構成を保守する手間を避ける．ホーム側のシークレット (`secrets/rekeyed/home/`) はユーザー SSH 鍵で復号するため，この注入が無いとログイン直後の `agenix` 統合 (Git 署名鍵等) が動作しない．

## 6. ホスト台帳と Nebula 台帳の分離

`fleet` ([flake/hosts.nix](../../flake/hosts.nix)) と `nodes` ([lib/nebula-fleet.nix](../../lib/nebula-fleet.nix)) は 2 つの台帳に分かれる．`fleet` はビルド対象 (`nixosConfigurations`) の定義であり Nix からのみ参照される．`nodes` はネットワーク上のメンバーシップであり，NixOS 設定 ([nixos/networking/nebula.nix](../../nixos/networking/nebula.nix)) と運用スクリプト ([scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh)) の双方が読む．1 つに統合しない理由は，評価対象の Nix ファイルへシェルスクリプトの依存を持ち込ませないためである ([fleet.ysh](../../scripts/nebula/lib/fleet.ysh) は純粋な Nix 評価を壊すことなく JSON として `nodes` を読む)．新規ホストは両方の台帳へ登録する ([新規ホスト追加手順](../operations/adding-a-host.md))．

---

## 関連ドキュメント

- [目次](../README.md) — 設計・運用ドキュメント一覧
- [ネットワーク構成](network.md) — IP/ドメイン割り当て台帳とフェイルオーバー設計
- [新規ホスト追加手順](../operations/adding-a-host.md) — 新規ノード追加の実行手順
