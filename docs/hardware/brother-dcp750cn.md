# Brother DCP-750CN (印刷・スキャン)

## 印刷 (CUPS ドライバと per-job シム)

CUPS キューとドライバは [nixos/services/printing/default.nix](../../nixos/services/printing/default.nix)，パッケージは [pkgs/by-name/cu/cups-brother-dcp750cn/package.nix](../../pkgs/by-name/cu/cups-brother-dcp750cn/package.nix) で定義する．

Brother のドライバは設定ファイル `brdcp750cnrc` を `/usr/local/Brother` 配下に置く設計だが，NixOS ではこのパスが書き込み不能である．そのため rc ファイルは A4 へパッチした上で store に配置し，永続オプションの既定値は読み取り専用で運用する．

ジョブごとのオプション (用紙サイズ，媒体，カラー，品質) は `brprintconf_dcp750cn` のシムが rc のジョブごと一時コピー (`BR_JOB_INF`) へ書き込むことで機能する．N-up 印刷は `psutils` (`psnup`) 経由である．

## スキャナー (brscan2)

SANE バックエンドは [nixos/services/scanning/default.nix](../../nixos/services/scanning/default.nix) と [pkgs/by-name/br/brscan2/package.nix](../../pkgs/by-name/br/brscan2/package.nix) で構成する．

Brother 純正の `brsaneconfig2 -a` はネットワークスキャナを `brsanenetdevice2.cfg` へ登録するが，書き込み先が読み取り専用の store パス配下であるため実行時登録はできない．`my.services.scanning.netDevices` がビルド時に `brsaneconfig2 -a` と同等の cfg を生成する．

`model` は `Brsane2.ini` と `models2/*.ini` で解決し，不明なモデルはビルドを失敗させる．各デバイスは `ip` か `nodename` のどちらか一方を指定する．

USB 接続の DCP-750CN (`04f9:01be`) は，パッケージが同梱する udev ルールで `ENV{libsane_matched}` を付与する．systemd の `70-uaccess.rules` と NixOS の scanner ACL ルールがこの値を拾い，ログインユーザーへアクセス権を与える．

## 関連ドキュメント

- [目次](../README.md): 全ドキュメントの索引
