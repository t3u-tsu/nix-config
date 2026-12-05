# バックアップと ZFS 保守

`shosoin-tan` の永続データ (Minecraft ワールド，Discord Bridge DB) を，同一ホストの ZFS Mirror (`/mnt/tank-1tb`) と同一拠点内の別マシン `kagutsuchi-sama` (`10.0.0.3`) のリモートリポジトリへ二重バックアップする．バックアップの実行頻度，保持世代 (`--keep-daily 7` など)，対象パスは [nixos/services/backup/default.nix](../../nixos/services/backup/default.nix) の宣言が情報源であるため，本ドキュメントでは再掲しない．両リポジトリとも拠点A 内にあるため，この構成はホスト障害に有効だが拠点全体の被災には別途外部保管が必要である．

## バックアップ状況の確認

```bash
# タイマー駆動のバックアップサービスの実行結果
systemctl status restic-backups-local-backup.service
systemctl status restic-backups-remote-backup.service
systemctl show -p Result --value restic-backups-local-backup.service
```

```bash
export RESTIC_PASSWORD=$(sudo cat /run/agenix/restic_password)
restic -r /mnt/tank-1tb/backups/minecraft snapshots
```

## リポジトリ整合性の検証

```bash
export RESTIC_PASSWORD=$(sudo cat /run/agenix/restic_password)

# ローカルリポジトリ
restic -r /mnt/tank-1tb/backups/minecraft check

# リモートリポジトリ (kagutsuchi-sama 宛て)
restic -r sftp:restic-shosoin@10.0.0.3:/mnt/data/backups/shosoin-tan check
```

`no errors were found` が出ればリポジトリは整合している．

## リストア手順

`shosoin-tan` の全損時は，`kagutsuchi-sama` のリモートバックアップから代替マシンへ復元する．代替ホストは [新規ホスト追加手順](adding-a-host.md) に従って NixOS を導入し，Nebula メッシュへ接続する．受信側の `restic-shosoin` アカウントは [secrets/master/services/backup/ssh_key.age](../../secrets/master/services/backup/ssh_key.age) に対応する公開鍵のみを許可するため，代替ホストには同鍵を配置し，`~/.ssh/config` の `Host 10.0.0.3` に `IdentityFile` を設定する．

```bash
export RESTIC_PASSWORD="<バックアップパスワード>"
export RESTIC_REPOSITORY="sftp:restic-shosoin@10.0.0.3:/mnt/data/backups/shosoin-tan"

# 最新スナップショットの ID を確認
restic snapshots

# 指定したディレクトリへリストア
restic restore latest --target /tmp/restore
```

復元したデータを所定のディレクトリへ配置し，所有権を `minecraft:minecraft` へ戻す．

```bash
sudo mkdir -p /srv/minecraft
sudo cp -r /tmp/restore/srv/minecraft/* /srv/minecraft/
sudo chown -R minecraft:minecraft /srv/minecraft

sudo mkdir -p /var/lib/minecraft-discord-bridge
sudo cp -r /tmp/restore/var/lib/minecraft-discord-bridge/* /var/lib/minecraft-discord-bridge/
sudo chown -R minecraft:minecraft /var/lib/minecraft-discord-bridge

sudo systemctl restart minecraft-server-lobby.service
sudo systemctl restart minecraft-server-nitac23s.service
sudo systemctl restart minecraft-discord-bridge.service
```

## ZFS プールの保守 (`tank-1tb`)

`shosoin-tan` のローカルストレージは 1 TB HDD × 2 台の ZFS Mirror である．自動スクラブタイマーは未設定のため，定期スクラブは手動で実行する．スクラブは全ブロックのチェックサム検証を行い，磁気劣化によるサイレントデータ破損を検知・自己修復する．

```bash
# スクラブの開始
sudo zpool scrub tank-1tb

# 進行状況と結果の確認
zpool status tank-1tb

# 必要に応じたスクラブの一時停止・中止
sudo zpool scrub -s tank-1tb
```

`zpool status` の読み方:

- `repaired`: ミラーのもう一方の正常ブロックで自動修復されたデータ量．
- `CKSUM`: チェックサム不整合の検知回数．非ゼロの場合はドライブの物理劣化を疑う．

### プール状態の診断

```bash
zpool status -x
```

`all pools are healthy` と出力されれば全プールが正常である．異常時は影響を受けたプール名と障害内容が表示される．

| ステータス | 意味と初動対応 |
| :--- | :--- |
| `ONLINE` | 全デバイスが正常．定期スクラブを継続する． |
| `DEGRADED` | ミラー内 1 台が故障・オフラインだが残り 1 台で読み書きは継続可能．速やかに `zpool replace` で交換する． |
| `FAULTED` | デバイスまたはプールが重篤な障害で隔離されている．ディスク接続を確認し，レスキュー環境からのインポートを検証する． |
| `UNAVAIL` | デバイスファイルが見つからない (物理切断，電源断，SATA 認識不良など)．ケーブル接続と `dmesg` を確認する． |

### SMART による予兆検知

ZFS のエラーカウンタが上昇する前に，`smartctl` で物理セクタの劣化を確認する．

```bash
sudo smartctl -a /dev/disk/by-id/<DISK_ID>
```

`Reallocated_Sector_Ct` (代替処理済みセクタ数)，`Current_Pending_Sector` (代替保留中セクタ数)，`Offline_Uncorrectable` (回復不能セクタ数) がいずれもゼロより大きくなっている場合は，ディスクの寿命が近づいている．

## ディスク交換・リシルバリング

ミラー内の 1 台が故障してプールが `DEGRADED` になった場合の交換手順．

1. `zpool status tank-1tb` でエラーが多発しているディスクの識別子を特定する．
2. `sudo poweroff` でシステムを停止し，故障 HDD を新品と物理交換する．
3. 起動後，新しいディスクの永続的デバイスパスを確認する:
   ```bash
   lsblk -o NAME,SIZE,SERIAL,MODEL,PATH
   ls /dev/disk/by-id/
   ```
4. プールへリプレースを指示する．旧ディスクが完全故障で切断済みの場合は，`zpool status` に表示される GUID を旧ディスク識別子に指定する:
   ```bash
   sudo zpool replace tank-1tb <旧ディスク識別子> /dev/disk/by-id/<新ディスクID>
   ```

リプレース指示の発行後，生存ディスクから新ディスクへのリシルバリングが自動開始される．`zpool status tank-1tb` で進捗を監視し，`resilvered <SIZE> in ... with 0 errors` まで完了を待つこと．リシルバリング中は電源切断や高負荷 I/O を避ける．

```bash
# 完了後，過去のエラーカウンタをリセットして最終確認
sudo zpool clear tank-1tb
zpool status -x
```

## ドライブ取り外し前の `zpool export`

物理ドライブを筐体から取り外す場合や他ホストへ移す場合は，電源を切る前に `sudo zpool export tank-1tb` でプールを書き出す．全ホスト共通設定 (`boot.zfs.forceImportRoot = false`) は誤インポートを防ぐため，export 済みでないプールは他ホストでの `zpool import` に失敗する．

## 関連ドキュメント

- [ドキュメント目次](../README.md)
- [nixos/services/backup/default.nix](../../nixos/services/backup/default.nix) — バックアップ対象，実行頻度，保持ポリシー
- [hosts/shosoin-tan/hardware.nix](../../hosts/shosoin-tan/hardware.nix) — ZFS プールのインポートとマウント宣言
- [日常運用](routine.md) — 世代管理，緊急ディスク回収，Minecraft 運用 CLI
