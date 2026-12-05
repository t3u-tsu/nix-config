# shosoin-tan / sando-kun (レガシー BIOS, ZFS)

## MBR ブートと by-id 指定

両機は第 1 世代 Intel Core 世代のマザーボードで UEFI ブートに非対応であるため，Legacy BIOS (MBR パーティションテーブル) で起動する ([hosts/shosoin-tan/default.nix](../../hosts/shosoin-tan/default.nix), [hosts/sando-kun/default.nix](../../hosts/sando-kun/default.nix))．`efiSupport = false` で ESP への配置を無効化し，ディスク先頭 512 バイト (MBR ブートセクタ) へ GRUB ステージ 1 を直接書き込む．

`boot.loader.grub.device` は `/dev/sda` 等の動的デバイス名でなく，シリアル番号を含む `/dev/disk/by-id/...` を指定する．SATA ケーブルの挿し替えや複数ディスクの認識順序変動で，ブートセクタの書き込み先を誤認して起動不能になることを防止するためである．

## ZFS の hostId と forceImportRoot

NixOS で ZFS を有効化する場合，意図しないホストによるプールの多重インポートとデータ破壊を防ぐため，32 ビット 16 進数の `networking.hostId` が必須である (未定義は評価時にアサーションエラー)．ZFS プールを運用するのは `shosoin-tan` (`8425e349`) のみで，[hosts/shosoin-tan/hardware.nix](../../hosts/shosoin-tan/hardware.nix) が `boot.zfs.extraPools = [ "tank-1tb" ]` で起動時にインポートする．

`boot.zfs.forceImportRoot = false` は [nixos/base/default.nix](../../nixos/base/default.nix) で全ホスト共通に明示する．NixOS 26.11 以降の既定値変更に備えた明示であり，他ホストへの誤アタッチやダーティな状態での破壊的インポートを防止する．レスキュー時にプールを手動インポートした場合は，再起動前に `zpool export` が必要である ([非常用アクセスと緊急復旧](../operations/emergency-access.md) の Live USB レスキュー項を参照)．

## 関連ドキュメント

- [目次](../README.md): 全ドキュメントの索引
- [バックアップと ZFS 保守](../operations/backup-and-zfs.md): Restic バックアップ復旧と ZFS Mirror 運用
- [非常用アクセスと緊急復旧](../operations/emergency-access.md): Live USB レスキューと緊急復旧手順
