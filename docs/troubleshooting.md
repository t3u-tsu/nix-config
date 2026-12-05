# トラブルシューティング

症状から復旧コマンドへたどるための参照．シークレットと緊急アクセスの長い手順は [シークレット管理](operations/secrets.md) と [緊急アクセス](operations/emergency-access.md) に置き，ここには初動の切り分けとコマンドのみを記載する．

| 症状 | 初動対応 | 該当節 |
| :--- | :--- | :--- |
| 適用直後の不具合，カーネルパニック | `switch --rollback`，ブートメニューから健全世代を選択 | [1.1](#11-適用直後のサービス不具合カーネルパニック) |
| emergency mode | `init=/bin/sh` から前世代の boot 設定を適用 | [1.2](#12-emergency-mode-と-initbinsh-緊急シェル) |
| ブートローダー破損 | Live USB レスキュー + `nixos-enter` | [1.3](#13-live-usb-レスキューと-nixos-enter) |
| 実機全損，ストレージ物理故障 | Bitwarden Master 鍵と Git リポジトリから再構築 | [1.4](#14-実機全損ストレージ全損時の再構築) |
| Nebula 不通 | 帯域外アクセス (`ssh <hostname>-cf`)，`nebula@nebula0` 再起動 | [2.1](#21-nebula-メッシュ不通) |
| 物理 LAN からの SSH 拒否 | 物理コンソールで `iptables -I` を一時開放 | [2.2](#22-物理-lan-からの-ssh-接続拒否) |
| 同一 LAN からの FQDN 不通 | `my.networking.local-network` による LAN IP 直接解決 | [2.3](#23-同一-lan-からの-fqdn-不通-nat-loopback) |
| SBC の証明書期限切れエラー | `chronyc makestep` 後に Nebula を再起動 | [2.4](#24-rtc-なし-sbc-の時刻ズレによる-nebula-起動失敗) |
| agenix 復号失敗 | ホスト公開鍵の突合と `just secret rekey` | [3.1](#31-agenix-復号失敗) |
| private flake input のフェッチ失敗 | `/root/.ssh` へデプロイキーを一時配備 | [3.2](#32-nix-config-private-リポジトリ取得エラー) |
| oo7-daemon 解錠失敗 | クレデンシャルの復号確認と再作成 | [3.3](#33-oo7-daemon-secret-service-の解錠失敗) |
| ビルド中の強制終了 (`exit code 137`) | 作業機からのリモートビルド，一時 swapfile | [4.1](#41-評価ビルド時のメモリ不足-oom) |
| flake lock 不整合 | ステージングと input 限定更新 | [4.2](#42-flake-lock-不整合) |
| `pkexec` 認証失敗 | 事前ビルド + `sudo` または `--target-host` へ切り替え | [4.3](#43-pkexec-の特権適用失敗) |

---

## 1. ブート・世代復旧

### 1.1 適用直後のサービス不具合・カーネルパニック

```bash
sudo nixos-rebuild switch --rollback
nix-env -p /nix/var/nix/profiles/system --list-generations
sudo /nix/var/nix/profiles/system-42-link/bin/switch-to-configuration switch
```

- GRUB (`BrokenPC`, `x1c7`, `kagutsuchi-sama`, `shosoin-tan`, `sando-kun`): 起動時に `Shift` または `Esc` を連打し，「NixOS - All configurations」から直前の正常世代を選ぶ．
- extlinux (`torii-chan`): U-Boot のカウントダウン中にキー入力して世代選択画面を出す．`/boot` は常に SD カードの `NIXOS_SD` にあるため，HDD 側の不具合時でも起動できる ([torii-chan の制約](hardware/torii-chan.md))．

旧世代での起動だけでは次回の `nixos-rebuild switch` で不具合設定が再適用されるため，原因コミットを `git revert` するか修正して健全な新世代を作る．

### 1.2 emergency mode と init=/bin/sh 緊急シェル

activation スクリプトが非ゼロ終了すると emergency mode へ移行する．[nixos/base/user.nix](../nixos/base/user.nix) で root パスワードは未設定 (アカウントロック) のため，メンテナンスプロンプトからはログインできない．GRUB のエントリ編集 (`e` キー) で `linux /nix/store/.../bzImage` 行の末尾に `init=/bin/sh` を追記して起動し，失敗ユニットを確認して前世代の boot 設定へ切り替える．

```bash
systemctl --failed
journalctl -xb -p 3
mount -o remount,rw /
ls -l /nix/var/nix/profiles/system-*-link
/nix/var/nix/profiles/system-<世代番号>-link/bin/switch-to-configuration boot
reboot -f
```

`init=/bin/sh` 環境には systemd がないため `boot` サブコマンドを指定する．ツールが不足する場合は `init=/bin/sh` の代わりに `systemd.unit=rescue.target` を追記し，systemd を起動したまま root シェルを取得する．

### 1.3 Live USB レスキューと nixos-enter

`grub_calloc` エラー等でブートメニューから復旧できない場合，インストーラ USB で起動し，`lsblk` / `blkid` でパーティションを確認してからストレージ構成別にマウントする．

```bash
# UEFI + GPT (BrokenPC, x1c7, kagutsuchi-sama)
mount /dev/disk/by-id/<root-partition> /mnt
mount /dev/disk/by-id/<efi-partition> /mnt/boot
# レガシー BIOS (shosoin-tan: SSD + ZFS)
mount /dev/disk/by-id/ata-CT480BX500SSD1_1946E3D7A95A-part3 /mnt
mount /dev/disk/by-id/ata-CT480BX500SSD1_1946E3D7A95A-part2 /mnt/boot
zpool import -f -R /mnt tank-1tb
# レガシー BIOS (sando-kun: ZFS 非搭載)
mount /dev/disk/by-id/ata-ST9250320AS_5SW1VK4F-part3 /mnt
mount /dev/disk/by-id/ata-ST9250320AS_5SW1VK4F-part2 /mnt/boot
# SBC (torii-chan-hdd)
mount /dev/disk/by-label/NIXOS_HDD /mnt
mount /dev/disk/by-label/NIXOS_SD /mnt/boot
nixos-enter --root /mnt
```

`nixos-enter` 後の復旧作業．

```bash
# SSH ホスト鍵の確認・修復 (公開鍵は age.rekey.hostPubkey と突合)
chmod 600 /etc/ssh/ssh_host_ed25519_key
# ブートローダーの強制再インストール
NIXOS_INSTALL_BOOTLOADER=1 /nix/var/nix/profiles/system/bin/switch-to-configuration boot
# 特定の健全世代をブート既定へ
/nix/var/nix/profiles/system-35-link/bin/switch-to-configuration boot
# ネットワークが使える場合は修正してリビルド
nixos-rebuild boot --flake .#<hostname>
# 脱出 (zpool export は shosoin-tan でインポートした場合のみ)
exit
umount -R /mnt
zpool export tank-1tb
reboot
```

`boot.zfs.forceImportRoot = false` が有効なため，`zpool export` を怠ると次回起動時にプールをインポートできず emergency mode に陥る ([サーバー機の制約](hardware/servers.md))．

### 1.4 実機全損・ストレージ全損時の再構築

ディスクが `lsblk` に列挙されない，または SMART エラーで I/O が返らない場合はストレージの物理故障である．Bitwarden Vault と GitHub リポジトリから再構築する．

| 保管先 | アイテム |
| :--- | :--- |
| 公開 Git リポジトリ (`github.com/t3u-tsu/nix-config`) | NixOS 構成と再暗号化シークレット |
| Bitwarden `nix-config/agenix-master-key` | agenix-rekey Master age 秘密鍵 |
| Bitwarden `nix-config/ssh/<hostname>` | 運用者 SSH 鍵 |
| Bitwarden `nix-config/nebula-ca/ca.key` | Nebula ルート CA 秘密鍵バックアップ |

- 管理端末 (`BrokenPC` または `x1c7`) が稼働している場合: [新規ホスト追加](operations/adding-a-host.md) の Step 1〜5 に従う (ディスク初期化，ホスト鍵の生成，`age.rekey.hostPubkey` 更新と `just secret rekey`，deploy key 設定，`nixos-install`)．ホスト鍵のローテーションは [シークレット管理](operations/secrets.md) を参照する．`shosoin-tan` のデータは起動後に [バックアップと ZFS 保守](operations/backup-and-zfs.md) に従い Restic から復元する．
- 管理端末が手元にない場合: Master 鍵を `/run/agenix-master` の tmpfs へ，運用者 SSH 鍵を `/root/.ssh/id_ed25519` へ配置して private input 用デプロイキーとして複製する．以降の手順は [新規ホスト追加](operations/adding-a-host.md) と共通で，Live USB 環境では `nix develop --command just secret rekey` を実行する．全損時のレシピは [緊急アクセス](operations/emergency-access.md) を参照する．

---

## 2. ネットワーク

### 2.1 Nebula メッシュ不通

切り分けは Cloudflare Tunnel 経由の帯域外アクセス → `nebula@nebula0` の状態とログ → ノード証明書の有効期限 → ファイアウォールの UDP 4242 → Lighthouse (`torii-chan`) の稼働の順に行う．

```bash
# 帯域外アクセス (~/.ssh/config に *-cf エイリアスがある場合．未設定時の接続は緊急アクセス参照)
ssh <hostname>-cf
# Nebula サービスの再起動とログ
sudo systemctl restart nebula@nebula0.service
sudo journalctl -u nebula@nebula0.service -e --no-pager
nebula-cert print -path hosts/<hostname>/nebula.crt
sudo iptables -I INPUT -p tcp --dport 22 -j ACCEPT
```

帯域外アクセスの仕様 (スマートフォンからの xterm.js 端末を含む) は [緊急アクセス](operations/emergency-access.md) を参照する．Lighthouse の物理 SBC が停止している場合は `just gcp status` / `just gcp auto status` で自動フェイルオーバー状態を確認し，`just gcp up` で `torii-chan-gcp` へ切り替える ([GCP フェイルオーバー](operations/gcp-failover.md))．証明書の期限切れや鍵の不整合は [シークレット管理](operations/secrets.md) の Nebula ノード証明書の手順で再発行する．

### 2.2 物理 LAN からの SSH 接続拒否

tower-server プロファイル ([nixos/profiles/tower-server/security.nix](../nixos/profiles/tower-server/security.nix)) は `services.openssh.openFirewall = false` とし，ポート 22 を Nebula インターフェース (`nebula0`) 経由のみ許可する．`torii-chan` は [nixos/services/gateway/ssh.nix](../nixos/services/gateway/ssh.nix) の `my.services.gateway.restrictAccess = true` で物理ポート 22 を遮断する．Nebula 停止中は物理 LAN 経由の SSH ができない．

物理ディスプレイとキーボードを接続し，TTY (`Ctrl+Alt+F1` / `Ctrl+Alt+F2`) へログインしてポート 22 を一時開放し，作業端末へ戻って修復する．

```bash
sudo iptables -I INPUT -p tcp --dport 22 -j ACCEPT
ssh t3u@192.168.x.x
sudo systemctl restart nebula@nebula0.service
sudo nixos-rebuild switch --flake .#<hostname>
```

### 2.3 同一 LAN からの FQDN 不通 (NAT loopback)

民生用ルータの NAT loopback (ヘアピン NAT) は未対応か初期設定で無効である．同一 LAN 内の端末が `torii-chan.t3u.uk` を解決するとルータの WAN IP が返り，パケットが破棄される (`Handshake timed out`)．デュアルスタック環境では glibc のアドレスソート (RFC 3484/6724) により IPv6 宛先が優先されて不通となる場合もある．同居ホストの `hosts/<hostname>/default.nix` で [nixos/networking/local-network.nix](../nixos/networking/local-network.nix) の `my.networking.local-network` を有効化すると，`/etc/hosts` が `torii-chan.t3u.uk` を LAN IP (`192.168.0.128`) へ固定解決し，`/etc/gai.conf` へ `precedence ::ffff:0:0/96 100` を注入して IPv4 を優先する．この設定を入れたホストは GCP フェイルオーバー時の Cloudflare DNS 切替へ追従しない．

```bash
sudo nixos-rebuild switch --flake .#<hostname>
getent hosts torii-chan.t3u.uk
```

### 2.4 RTC なし SBC の時刻ズレによる Nebula 起動失敗

`torii-chan` はハードウェア RTC を持たず，異常終了後の再起動でシステムクロックが過去へ巻き戻る．chrony の同期前に `nebula@nebula0.service` が起動すると `nebula certificate for this host is expired` が出る ([torii-chan の制約](hardware/torii-chan.md))．

```bash
timedatectl
chronyc tracking
sudo chronyc makestep
sudo systemctl restart nebula@nebula0.service
sudo systemctl restart chronyd.service   # 同期が進まない場合
```

---

## 3. シークレット・認証

### 3.1 agenix 復号失敗

`age: error: no identity matched any of the recipients` が出て `/run/agenix/` 配下へ平文が展開されない場合，ホスト鍵の整合を確認する．`hosts/<hostname>/default.nix` の `age.rekey.hostPubkey` が `ssh-ed25519 ...` 形式で実機の公開鍵と一致するか確認する (`age1...` 形式では復号できない．agenix は復号時に SSH 秘密鍵を `age -i` へ渡すため)．

```bash
cat /etc/ssh/ssh_host_ed25519_key.pub
sudo chmod 600 /etc/ssh/ssh_host_ed25519_key
just secret rekey
git diff secrets/rekeyed/hosts/<hostname>/
sudo nixos-rebuild switch --flake .#<hostname>
sudo ls -la /run/agenix/
```

作業端末の `home-manager` 側 `agenix.service` が `~/.ssh/id_ed25519 not present` で失敗する場合は，`just secret doctor` で診断し，`just secret ssh-restore` で Bitwarden から鍵を復元する．Bitwarden 保管と鍵のライフサイクルは [シークレット管理](operations/secrets.md) を参照する．

### 3.2 nix-config-private リポジトリ取得エラー

[flake.nix](../flake.nix) の private flake input は `git+ssh://git@github-nix-config-private/t3u-tsu/nix-config-private` を参照する．SSH エイリアスは [nixos/base/private-config.nix](../nixos/base/private-config.nix) が `/etc/ssh/ssh_config` へ定義するため，未適用マシンでは root の SSH 設定にエイリアスがなく Flake 評価自体が失敗する．新規インストール時は [scripts/install/setup-deploy-key.sh](../scripts/install/setup-deploy-key.sh) が known_hosts の登録，デプロイキーの復号と配置，`github-nix-config-private` エイリアスの定義をまとめて実行する．手動の手順と適用後のクリーンアップは [新規ホスト追加](operations/adding-a-host.md) を参照する．手動でデプロイキーだけを配置する場合は次で行う．

```bash
sudo install -d -m 700 /root/.ssh
sudo age -d -i /etc/ssh/ssh_host_ed25519_key \
  secrets/rekeyed/hosts/<hostname>/*-deploy_key.age \
  | sudo tee /root/.ssh/nix-config-private_deploy_key >/dev/null
sudo chmod 600 /root/.ssh/nix-config-private_deploy_key
```

### 3.3 oo7-daemon (Secret Service) の解錠失敗

`Failed to open system credential oo7.keyring-encryption-password` や `failed to unlock, incorrect secret.` が出る場合，[nixos/services/desktop/oo7.nix](../nixos/services/desktop/oo7.nix) の `oo7-daemon` が `systemd-creds` で暗号化したクレデンシャル (`~/.config/credstore.encrypted/oo7.keyring-encryption-password`) の取り込みに失敗している．状態は `systemctl --user status oo7-daemon` と `journalctl --user -u oo7-daemon -b` で確認する．

- クレデンシャルが存在しない場合，または UEFI ファームウェア更新・TPM2 状態変化・`/etc/machine-id` 再生成により `systemd-creds decrypt --user --name=oo7.keyring-encryption-password ...` が失敗する場合は，[シークレット管理](operations/secrets.md) のクレデンシャル作成手順で再作成する (`x1c7`, `BrokenPC` は `host+tpm2` 封印．TPM2 非搭載機は `--with-key=host+tpm2` を外す)．

gnome-keyring からの移行環境で旧 `~/.local/share/keyrings/login.keyring` が残りパスワードが一致しない場合は，`login.keyring.bak-<date>` へ退避してからデーモンを再起動する．退避後は次回のシークレット保存時に新しい `login.keyring` が作られ，中身はバックアップから手動で再登録する．

---

## 4. ビルド・デプロイ

### 4.1 評価・ビルド時のメモリ不足 (OOM)

`torii-chan` (物理 RAM 1 GB) 等でローカルビルドが OOM Killer に終了される (`exit code 137`) 場合は，作業機でビルドして適用のみ行うリモートビルド，並列数制限 (`--max-jobs 1 --cores 1`)，または一時 swapfile を使用する．具体的な実行コマンドは [定期保守と日常運用](operations/routine.md) を参照する (SBC 制約の背景は [torii-chan の制約](hardware/torii-chan.md))．

### 4.2 flake lock 不整合

`cannot update locked input` や `Git tree is dirty` の対処．Flakes は Git の index に登録済みのファイルのみを評価するため，新規 `.nix` ファイルはステージングが必要である．`nix flake update` の一括更新は nvfetcher 管理ファイルとの齟齬と不要な大規模リビルドを招くため，input を限定して更新する．`follows` 制約とキャッシュの扱いは `nix-cache-optimization` スキルを参照する．

```bash
git status
git add -A
nix flake update <input-name>
git checkout flake.lock   # 意図しない依存解決の崩壊時は lockfile を復元
nix flake check            # コミット前の検証
```

### 4.3 pkexec の特権適用失敗

`pkexec` は Polkit 認証ダイアログに依存するため，SSH セッション，ヘッドレスサーバー (`torii-chan`, `shosoin-tan`, `sando-kun`, `kagutsuchi-sama`)，tmux / screen 内では認証に失敗する．一般ユーザーで事前ビルドを済ませたうえで `sudo` を使い，リモートホストは `--target-host` で適用する．

```bash
nix build .#nixosConfigurations.<hostname>.config.system.build.toplevel --no-link
sudo nixos-rebuild dry-activate --flake .#<hostname>
sudo nixos-rebuild switch --flake .#<hostname>
nixos-rebuild switch --flake .#<hostname> \
  --target-host t3u@10.0.0.<octet> \
  --sudo --ask-sudo-password
```

---

## 関連ドキュメント

- [目次](README.md): 全ドキュメントの索引
- [シークレット管理](operations/secrets.md): agenix-rekey, Bitwarden, systemd-creds クレデンシャルの管理手順
- [緊急アクセス](operations/emergency-access.md): Cloudflare Tunnel による帯域外アクセスと全損時のブートストラップ
- [新規ホスト追加](operations/adding-a-host.md): ディスク準備からインストールまでの標準手順
- [GCP フェイルオーバー](operations/gcp-failover.md): Lighthouse 停止時の GCP 切替運用
- [バックアップと ZFS 保守](operations/backup-and-zfs.md): Restic バックアップ運用とプール保守
- [torii-chan の制約](hardware/torii-chan.md): Orange Pi Zero3 の USB HDD・サンドボックス・RTC 制約
- [サーバー機の制約](hardware/servers.md): shosoin-tan / sando-kun の MBR ブートと ZFS 制約
