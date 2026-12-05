# torii-chan (Orange Pi Zero3)

## USB HDD ルートの安定化

USB 接続の 2.5 インチ SATA HDD をルートドライブとして使う ([hosts/torii-chan/fs-hdd.nix](../../hosts/torii-chan/fs-hdd.nix))．JMicron JMS583 USB-SATA ブリッジ (`152d:0583`) は UAS 動作時にタイムアウトや I/O エラーを起こすため，`usb-storage.quirks=152d:0583:u` で UAS を無効化し USB Mass Storage ドライバで駆動する．

USB デバイスはバスのリセットとスピンアップに時間を要するため，`rootdelay=10` で initrd 内のマウントタイムアウトを回避する．

SD カードをルートに使わない理由はフラッシュの書き込み耐性である．24 時間稼働のゲートウェイ用途でログと Nix store 更新を SD に書き込むと早期摩耗死する．本番構成 `torii-chan-hdd` は `/boot` のみ SD (`NIXOS_SD`)，ルートは HDD (`NIXOS_HDD`) へ分離する．SD 単体構成 `torii-chan-sd` は [fs-sd.nix](../../hosts/torii-chan/fs-sd.nix) を使う．

## HDD の APM と SMART 監視

WD Scorpio Blue 等の 2.5 インチ HDD は APM 既定値でアイドル数十秒ごとにヘッドを退避し，`Load_Cycle_Count` が急増して短寿命化する．`hdd-apm` サービスが起動時に `hdparm -B 255` を実行して退避を抑止する．

`services.smartd.autodetect` は無効化し，監視対象を `-d sat` で明示する．USB ブリッジ越しの自動プローブは異常動作を起こすためである．

```bash
sudo hdparm -I /dev/disk/by-label/NIXOS_HDD | grep -i "Advanced power management"
```

## Allwinner カーネルのサンドボックス制約

Allwinner H618 向けカーネルは `user_namespaces` と `seccomp BPF` のサポートが不完全で，Nix の標準ビルドがサンドボックス環境の作成やシステムコールフィルタでエラーになる．[nixos/profiles/sbc/default.nix](../../nixos/profiles/sbc/default.nix) は `sandbox = false`, `filter-syscalls = false` を設定し，リモートデプロイ時にも `--option sandbox false --option filter-syscalls false` の付与が必須である．

1 GB 物理 RAM では Nix 評価や並列タスクで OOM Killer が発動しやすいため，4 GB のスワップファイルを確保し `vm.swappiness = 10` でディスクスワップへの書き出しを遅延させる．大規模評価とビルドは作業機からのリモートビルドに寄せる．

```bash
nixos-rebuild switch --flake .#torii-chan-hdd \
  --target-host t3u@10.0.0.1 --build-host localhost \
  --sudo --ask-sudo-password \
  --option sandbox false --option filter-syscalls false
```

## RTC なしによる時刻ズレ

本機にハードウェア RTC はなく，停電等の異常終了後に再起動するとシステムクロックが過去へ巻き戻る．`chrony` の NTP 同期完了前に `nebula@nebula0.service` が起動すると，ノード証明書の有効期間との不整合で `nebula certificate for this host is expired` が出て Nebula が起動に失敗する．`after = [ "time-sync.target" ]` を設定済みだが，WAN へ到達できない場合や待機タイムアウト時はズレたまま起動する．時刻を手動同期してから Nebula を再起動する．

```bash
chronyc tracking
sudo chronyc makestep
sudo systemctl restart nebula@nebula0.service
sudo systemctl restart chronyd.service   # 同期が進まない場合
```

## 関連ドキュメント

- [目次](../README.md): 全ドキュメントの索引
