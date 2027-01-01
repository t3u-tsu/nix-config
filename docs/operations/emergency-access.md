# 非常用アクセスと緊急復旧

Nebula メッシュ VPN の不通や Lighthouse 停止時の帯域外 SSH 接続 (Cloudflare Tunnel)，および起動不能・Live USB レスキュー・実機全損時の緊急復旧手順．

Cloudflare Tunnel は各ホストの `cloudflared` がエッジへ張るアウトバウンド接続のみで動作する．ルータのポート開放，物理 LAN，Nebula 証明書，WAN 側ファイアウォール設定に依存せず到達できる．

## 接続手順

### PC CLI

```bash
# 短縮エイリアスで接続
ssh torii-chan-sbc-cf

# GCP 待機 VM の専用 Tunnel へ接続
ssh torii-chan-gcp-cf

# FQDN を直接指定して接続
ssh shosoin-tan.099102.xyz

# ~/.ssh/config に依存しない一時接続
ssh -o ProxyCommand="cloudflared access ssh --hostname torii-chan-sbc.099102.xyz" t3u@torii-chan-sbc.099102.xyz
```

- 接続元に `cloudflared` がない環境では `nix shell nixpkgs#cloudflared` で導入する (`nix develop` や `network-tools` 環境には同梱)．
- 初回接続時とトークン期限切れ時はブラウザが開き，Access 認証を通過するとターミナル側で SSH セッションが確立する．

### Web ブラウザ

1. スマートフォンまたは PC のブラウザで `https://<hostname>.099102.xyz` を開く (例: `https://torii-chan-sbc.099102.xyz`)．
2. Access 認証画面でメールアドレスを入力し，OTP または SSO 認証を通過する．
3. xterm.js ベースの Web ターミナル上でユーザー `t3u` の SSH セッションが自動起動する (PC 非携行時も同じ復旧作業が可能)．

### 短期証明書の有効期限 (3 分)

Cloudflare SSH CA が発行するクライアント証明書の有効期限は 3 分だが，この制限は SSH ハンドシェイク時にのみ適用され，確立済みセッションは期限経過後も継続する．作業中に切断された場合は，再接続時に Access 認証をやり直す．

## Nebula 障害発生時の復旧コマンド

Tunnel 経由でログインした後，次の切り分けと復旧を実行する．

```bash
# 1. Nebula サービスの状態確認と再起動
sudo systemctl status nebula@nebula0.service
sudo systemctl restart nebula@nebula0.service

# 2. ファイアウォール誤遮断の一時解除 (TCP 22 を一時許可)
sudo nixos-firewall-tool open tcp 22

# 3. 直前の健全な世代へのロールバック
sudo nixos-rebuild switch --rollback
```

- Nebula 再起動後は `ping 10.115.X.Y` でメッシュ内疎通を確認し，`resolvectl query <hostname>.internal` と通常の `ssh <hostname>` (Nebula 経由) で名前解決と SSH が戻ることを確かめる．
- 開放した TCP 22 は，復旧後に `sudo nixos-firewall-tool close tcp 22` で閉じる．

作業マシンから設定を適用し直す場合は Tunnel 経由でデプロイする．

```bash
just deploy switch <host> --cf
```

## 起動不能・レスキュー復旧

### emergency mode (`init=/bin/sh`)

root はロック済み ([シークレット & 鍵運用](secrets.md)) のため，emergency mode のメンテナンスプロンプトからはログインできない．

1. GRUB のエントリ編集 (`e` キー) で `linux` 行末尾に `init=/bin/sh` を追記して起動する (systemd が必要な場合は `systemd.unit=rescue.target` を指定)．
2. 失敗ユニットを確認し，前世代の boot 設定へ切り替えて再起動する．

```bash
systemctl --failed
journalctl -xb -p 3
mount -o remount,rw /
ls -l /nix/var/nix/profiles/system-*-link
/nix/var/nix/profiles/system-<世代番号>-link/bin/switch-to-configuration boot
reboot -f
```

### rescue-iso (レスキュー・プロビジョニング ISO)

x86_64-linux 向けの専用レスキュー・プロビジョニング ISO を [nixos/images/rescue-iso.nix](../../nixos/images/rescue-iso.nix) で定義する．`installation-cd-minimal.nix` を基に，データバックアップ，ディスク検査，ハードウェア情報収集のツールと SSH サーバーを含める．Flake 出力は `legacyPackages.x86_64-linux.rescue-iso` で，`nix flake check` による評価の対象になる一方，ISO ビルドは既定のパッケージビルドに含めない．

```bash
# ISO をビルドする
just hardware build-rescue-iso
nix build .#rescue-iso
```

ビルドした ISO は USB メディアへ書き出すか Ventoy のデータ領域へ配置して起動する．UEFI と BIOS の両方でブートでき，ZFS, btrfs, ntfs, vfat を扱える．

SSH の root ログインは公開鍵認証のみを受け付け，[lib/fleet.nix](../../lib/fleet.nix) の `adminAuthorizedKeys` に登録した公開鍵を許可する．ローカルコンソールは `installation-cd-minimal.nix` の自動ログインを維持し，物理アクセスの緊急手段として使う．秘密情報は ISO に含めない．起動後のホストは mDNS ホスト名 `nixos-rescue.local` で到達できる．

```bash
ssh root@nixos-rescue.local
```

データバックアップの取得，ハードウェア障害の調査，クリーンな NixOS の再構築に使用する．

### Live USB レスキューと nixos-enter

ブートメニューから復旧できない場合は，インストーラ USB から起動してストレージ構成別にマウントし `nixos-enter` で修復する．

```bash
# UEFI + GPT (BrokenPC, x1c7, kagutsuchi-sama)
mount /dev/disk/by-id/<root-partition> /mnt
mount /dev/disk/by-id/<efi-partition> /mnt/boot
# レガシー BIOS (shosoin-tan: SSD + ZFS)
mount /dev/disk/by-id/ata-CT480BX500SSD1_1946E3D7A95A-part3 /mnt
mount /dev/disk/by-id/ata-CT480BX500SSD1_1946E3D7A95A-part2 /mnt/boot
zpool import -f -R /mnt tank-1tb
# レガシー BIOS (komainu-kun: ZFS 非搭載)
mount /dev/disk/by-id/ata-ST9250320AS_5SW1VK4F-part3 /mnt
mount /dev/disk/by-id/ata-ST9250320AS_5SW1VK4F-part2 /mnt/boot
# SBC (torii-chan-sbc-hdd)
mount /dev/disk/by-label/NIXOS_HDD /mnt
mount /dev/disk/by-label/NIXOS_SD /mnt/boot
nixos-enter --root /mnt
```

`nixos-enter` 後にブートローダーを再インストールし，アンマウントして再起動する．

```bash
NIXOS_INSTALL_BOOTLOADER=1 /nix/var/nix/profiles/system/bin/switch-to-configuration boot
# 特定世代をブート既定へ戻す場合
/nix/var/nix/profiles/system-<世代番号>-link/bin/switch-to-configuration boot
exit
umount -R /mnt
zpool export tank-1tb   # shosoin-tan で ZFS プールをインポートした場合のみ
reboot
```

`boot.zfs.forceImportRoot = false` のため，`shosoin-tan` で ZFS プールを手動インポートした場合は再起動前に `zpool export tank-1tb` を実行する ([サーバー機の制約](../hardware/servers.md))．

### 実機・ストレージ全損時の再構築

ストレージの物理故障や実機全損時は，公開 Git リポジトリと Bitwarden Vault から再構築する．

| 保管先 | アイテム |
| :--- | :--- |
| 公開 Git リポジトリ (`github.com/t3u-tsu/nix-config`) | NixOS 構成と再暗号化シークレット |
| Bitwarden `nix-config/agenix-master-key` | agenix-rekey Master age 秘密鍵 |
| Bitwarden `nix-config/ssh/<hostname>` | 運用者 SSH 鍵 |
| Bitwarden `nix-config/nebula-ca/ca.key` | Nebula ルート CA 秘密鍵バックアップ |

- OS の再構築は [新規ホスト追加](adding-a-host.md) に従う．
- 作業マシンが手元にない場合は，Master 鍵を `/run/agenix-master` の tmpfs へ，運用者 SSH 鍵を `/root/.ssh/id_ed25519` へ配置し，`nix develop --command just secret rekey` を実行する．
- `shosoin-tan` のデータ復元は [バックアップと ZFS 保守](backup-and-zfs.md) に従う．

## Tunnel 経路自体が繋がらない場合の切り分け

- LAN 内の別ホストや `ping 10.115.X.Y` で対象機の電源と LAN 到達性を確認する．
- 別ホストの `ssh <hostname>-cf` が通る場合は接続元の問題，全滅の場合はエッジ側または対象機の `cloudflared` (トークン失効等) を疑い，対象機のコンソールまたは他経路で状態を確認する．
- エッジ側の Tunnel 状態とコネクタは作業マシンから `cf tunnels list` で確認し，トークン失効時は `cf tunnels token get <UUID>` で再取得する．

```bash
sudo systemctl status cloudflared-emergency-ssh.service
journalctl -u cloudflared-emergency-ssh.service -n 50
```

## GCP フェイルオーバー時の注意

フェイルオーバー中も `torii-chan-sbc-cf` は物理 SBC (`torii-chan-sbc`) へ，`torii-chan-gcp-cf` は待機 VM (`torii-chan-gcp`) へ接続する．両ホストは専用 Tunnel と独立した Nebula IP (`10.115.64.1`, `10.115.64.2`)・証明書・ノード鍵を持ち，`programs.ssh.knownHosts` がそれぞれの SSH 公開鍵を Nix で固定するため，`ssh-keygen -R` による `known_hosts` の更新は不要である．切替手順は [GCP フェイルオーバー運用](gcp-failover.md) を参照する．

## 仕組みと認証の 3 層

| 項目 | 内容・定義元 |
| :--- | :--- |
| 対象ホストと FQDN | 全サーバー (5 台: `torii-chan-sbc`, `torii-chan-gcp`, `komainu-kun`, `kagutsuchi-sama`, `shosoin-tan`)，Public Hostname `<hostname>.099102.xyz`，ホストごとに専用 Tunnel |
| クライアント設定 | 短縮エイリアス (`*-cf`) と ProxyCommand は [home/programs/ssh.nix](../../home/programs/ssh.nix) で定義 |
| SSH ホスト鍵固定 | `programs.ssh.knownHosts` で Nebula ノードであるサーバーの Nebula IP と `<hostname>.internal`，各サーバーの非常用 SSH FQDN の公開鍵を Nix に固定 (`10.115.64.1`, `torii-chan-sbc.internal`, `torii-chan-sbc.099102.xyz` は SBC の鍵のみ，`10.115.64.2`, `torii-chan-gcp.internal`, `torii-chan-gcp.099102.xyz` は GCP VM の鍵のみ，共有エイリアス `torii-chan.internal` は双方の鍵を登録) |
| サーバー設定 | [nixos/services/emergency-ssh/default.nix](../../nixos/services/emergency-ssh/default.nix) (`my.services.emergencySsh` は [tower-server](../../nixos/profiles/tower-server/default.nix) と [gateway](../../nixos/profiles/gateway/default.nix) の各プロファイルで `lib.mkDefault true` により既定有効) がトンネルと CA を登録し，`secrets/master/hosts/<hostname>/emergency_ssh_token.age` を参照 |

認証の 3 層:

1. Cloudflare Access がメール OTP または SSO で管理者を認証し，未認証通信をエッジで遮断する．
2. Web ターミナル接続時はエッジが Cloudflare SSH CA の短期クライアント証明書を発行し，ホスト側 `sshd` が `/etc/ssh/cloudflare_ca.pub` と `/etc/ssh/auth_principals/t3u` で検証する．
3. PC CLI 接続時はユーザー `t3u` の ED25519 公開鍵 (`~/.ssh/authorized_keys`) による認証を別途要求する．

## 新規ホストへの導入とトークン更新

1. Cloudflare Zero Trust ダッシュボード (Networks → Tunnels) で対象ホスト用の Tunnel を作成し，Public Hostname に `<hostname>.099102.xyz` (サービス `SSH -> localhost:22`) を設定する．
2. 発行された Tunnel Token を [シークレット & 鍵運用](secrets.md) の手順でシークレットへ登録する．既存 Tunnel の Token は `cf tunnels list` で UUID を確認したうえで `cf tunnels token get <UUID>` から取得できる．

```bash
# 既存トークンの更新 (新規登録時は .secrets-staging/ 経由で取り込む)
just secret edit secrets/master/hosts/<hostname>/emergency_ssh_token.age
just secret rekey
```

設定反映後に `sudo systemctl status cloudflared-emergency-ssh.service` でデーモンの稼働を確認する．

## 関連ドキュメント

- [目次](../README.md)
- [新規ホスト追加](adding-a-host.md): OS インストールと全損時の再構築手順
- [GCP フェイルオーバー運用](gcp-failover.md): 待機 VM (`torii-chan-gcp`) の切替・切り戻しと専用 Tunnel (`torii-chan-gcp-cf`) 利用
- [バックアップと ZFS 保守](backup-and-zfs.md): Restic リストアと ZFS プール復旧
- [シークレット & 鍵運用](secrets.md): Tunnel トークンの暗号化登録と鍵ライフサイクル
- [サーバー機の制約](../hardware/servers.md): shosoin-tan / komainu-kun の MBR ブートと ZFS 制約
