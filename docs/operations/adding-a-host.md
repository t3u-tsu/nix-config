# 新規ホスト追加手順

新規マシンへ NixOS を導入し，ホスト鍵・シークレット・Nebula を設定してフリートへ参加させる実行手順．Nebula IP は [ネットワーク構成](../architecture/network.md) の台帳で `10.115.64.0/18` の第 3 オクテット役割ブロック (`block`) と第 4 オクテット (`octet`) の空きを確認して割り当てる．

## 1. ディスクの準備とホスト鍵の生成 (対象機)

NixOS 公式の minimal インストーラ USB で起動し，実機コンソールまたは `ssh root@<target-ip>` で作業する．カスタムのレスキュー・プロビジョニング ISO ([nixos/images/rescue-iso.nix](../../nixos/images/rescue-iso.nix)) を使う場合は `just hardware build-rescue-iso` でビルドし，起動後に `ssh root@nixos-rescue.local` で接続する ([非常用アクセスと緊急復旧](emergency-access.md))．agenix-rekey 用の SSH ホスト鍵を対象ディスクへ書き込むため，先にパーティショニングとマウントを済ませる．

UEFI の場合:

```bash
sudo parted -s /dev/nvme0n1 -- mklabel gpt
sudo parted -s /dev/nvme0n1 -- mkpart ESP fat32 1MiB 512MiB
sudo parted -s /dev/nvme0n1 -- set 1 esp on
sudo parted -s /dev/nvme0n1 -- mkpart primary ext4 512MiB 100%
sudo mkfs.fat -F 32 /dev/nvme0n1p1
sudo mkfs.ext4 /dev/nvme0n1p2

sudo mount --mkdir /dev/nvme0n1p2 /mnt
sudo mount --mkdir /dev/nvme0n1p1 /mnt/boot
```

BIOS の場合:

```bash
sudo parted -s /dev/sda -- mklabel msdos
sudo parted -s /dev/sda -- mkpart primary linux-swap 1MiB 8GiB
sudo parted -s /dev/sda -- mkpart primary fat32 8GiB 8.5GiB
sudo parted -s /dev/sda -- set 2 boot on
sudo parted -s /dev/sda -- mkpart primary ext4 8.5GiB 100%
sudo mkswap /dev/sda1 && sudo swapon /dev/sda1
sudo mkfs.fat -F 32 /dev/sda2
sudo mkfs.ext4 /dev/sda3

sudo mount --mkdir /dev/sda3 /mnt
sudo mount --mkdir /dev/sda2 /mnt/boot
```

`findmnt /mnt` で対象ディスクが `/mnt` へマウントされていることを確認してから，ホスト鍵を生成する (`init-host-key.sh` は `/mnt` がマウントポイントでない場合に中断する)．

```bash
git clone https://github.com/t3u-tsu/nix-config.git
cd nix-config
sudo ./scripts/install/init-host-key.sh
```

- [scripts/install/](../../scripts/install/) は `.sh` ラッパーと `.ysh` 本体の 2 層構造である．minimal インストーラ ISO に `ysh` がない場合はラッパーが `nix-shell` で一時導入してから本体を実行する (`ysh` がある環境では `.ysh` を直接実行可)．
- `/mnt/etc/ssh/ssh_host_ed25519_key` が既に存在する場合は再生成せず公開鍵のみ表示する (次手順で SSH 経由で自動取得)．

## 2. ホスト定義の作成 (作業マシン)

```bash
git fetch origin main
git worktree add -b feat/add-<hostname> .worktrees/add-<hostname>/main origin/main
ln -sf ~/nix-config/.pre-commit-config.yaml .worktrees/add-<hostname>/main/.pre-commit-config.yaml
cd .worktrees/add-<hostname>/main
cp -r hosts/_template hosts/<hostname>
```

対象機から SSH 経由でハードウェア構成とホスト公開鍵を取得する．

```bash
ssh root@<target-ip> "nixos-generate-config --root /mnt --dir /tmp && cat /tmp/hardware-configuration.nix" > hosts/<hostname>/hardware.nix
TARGET_PUBKEY=$(ssh root@<target-ip> "cat /mnt/etc/ssh/ssh_host_ed25519_key.pub")
```

- `hosts/<hostname>/hardware.nix` のデバイスパスは必要に応じて `/dev/disk/by-id/` へ置き換える．
- `TARGET_PUBKEY` は [lib/fleet.nix](../../lib/fleet.nix) の `hosts.<hostname>.sshHostPubkey` へ設定する．
- Nebula は [lib/fleet.nix](../../lib/fleet.nix) の `nebula` 定義があるホストで既定有効になり，追加の `extraInbound` ルールはサービスモジュールまたはプロファイルへ定義する．
- [lib/fleet.nix](../../lib/fleet.nix) の `hosts` と `hostOrder` へホストを登録し，`nebula.block` と `nebula.octet` を割り当て IP の第 3・第 4 オクテットと一致させ，`groups` は `allowedNebulaGroups` の値を指定する (NixOS 設定・デプロイ対象・Nebula 運用スクリプト・内部 DNS のすべてが参照する)．`<hostname>.internal` の名前解決は更新後の設定を 2 台の Lighthouse (`torii-chan-sbc`, `torii-chan-gcp`) とクライアント側ホストへ適用してから有効になる．適用前は Nebula IP (`10.115.<block>.<octet>`) で疎通を確認するか，先に Lighthouse と作業マシンへ設定を適用してから `resolvectl query <hostname>.internal` と `ssh t3u@<hostname>.internal` を実行する．SBC 制約は `profile` ではなく，[hosts/torii-chan-sbc/default.nix](../../hosts/torii-chan-sbc/default.nix) のように [nixos/profiles/sbc/default.nix](../../nixos/profiles/sbc/default.nix) を import するホストモジュールで適用する．複数起動媒体は `variants` の `extraModules` にファイルシステム差分を渡して扱う ([設計メモ](../architecture/design-notes.md))．

```nix
# lib/fleet.nix
hosts = {
  # ...
  <hostname> = {
    system = "x86_64-linux";
    profile = "tower-server";
    sshHostPubkey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...";
    nebula = {
      block = 70; # 用途に応じた第 3 オクテットの役割ブロック
      octet = 4;  # ブロック内で未使用の第 4 オクテット
      groups = [ ]; # グループ不要時は空リスト，指定時は allowedNebulaGroups の値
    };
  };
};

hostOrder = [
  # ...
  "<hostname>"
];
```

## 3. シークレットの登録と再暗号化 (作業マシン)

- root はロック済み ([シークレット & 鍵運用](secrets.md)) のため，一般ユーザーのみ設定する．
- Nebula ノード証明書の発行 (`-name "<hostname>"`, `-networks "10.115.<block>.<octet>/18"`，必要な場合のみ `-groups "<group>"`) は [シークレット & 鍵運用](secrets.md) の手順で実行する．
- `emergency_ssh_token` は [非常用アクセスと緊急復旧](emergency-access.md) で Tunnel を作成し，[シークレット & 鍵運用](secrets.md) の手順で取り込む．

```bash
just secret set-host-password <hostname>
just secret rekey
```

`secrets/rekeyed/hosts/<hostname>/` に当該マシンの SSH ホスト鍵で復号可能な暗号化ファイル群が生成される (手順 5 で使用する `*-deploy_key.age` を含む)．

## 4. 事前検証と push (作業マシン)

Flake は Git 管理下のファイルのみを参照するため，変更をインデックスへ追加してから検証する．

```bash
git add -A
nix flake check --no-build
nix build .#nixosConfigurations.<hostname>.config.system.build.toplevel --no-link
```

検証が通ったらコミットし，`feat/add-<hostname>` ブランチをリモートへ push する (手順 5 の対象機はこのブランチを取得する)．

## 5. インストール (対象機)

```bash
cd nix-config
git fetch origin feat/add-<hostname>
git switch feat/add-<hostname>
sudo ./scripts/install/setup-deploy-key.sh <hostname>
```

- `setup-deploy-key.sh` は `/mnt/etc/ssh/ssh_host_ed25519_key` で `secrets/rekeyed/hosts/<hostname>/*-deploy_key.age` を復号し，`/root/.ssh/nix-config-private_deploy_key` と `github-nix-config-private` エイリアスを `~/.ssh/config` へ設定する．
- インストーラ環境の `/root/.ssh` は RAM 上にあり再起動で消える．起動後のシステムでは [nixos/base/private-config.nix](../../nixos/base/private-config.nix) が `/etc/ssh/ssh_config` と `/etc/ssh/ssh_known_hosts` を管理する．

```bash
sudo nixos-install --no-root-passwd --flake .#<hostname>
sudo reboot
```

## 6. 事後確認

```bash
ping -c 3 10.115.<block>.<octet>     # 別ノードから対象機の Nebula IP 宛に疎通確認
resolvectl query <hostname>.internal # nebula0 の Split DNS による名前解決
ssh t3u@<hostname>.internal          # Nebula 経由の SSH ログイン
```

- `resolvectl query <hostname>.internal` と `ssh t3u@<hostname>.internal` は，更新後の設定を Lighthouse とクライアント側ホストへ適用済みであることが前提である．未適用の場合は `ping -c 3 10.115.<block>.<octet>` と `ssh t3u@10.115.<block>.<octet>` で疎通を確認し，先に Lighthouse と作業マシンへ設定を適用する．
- 対象機上で `sudo ls -la /run/agenix/` を実行し，`user_password_hash`, `nebula_key`, `deploy_key` 等のシンボリックリンクが存在し，対象デーモンと root から読み取り可能なことを確認する．
- Nebula が不通の場合は [非常用アクセスと緊急復旧](emergency-access.md) を参照する．

## 関連ドキュメント

- [目次](../README.md): 設計・運用ドキュメント一覧
- [シークレット & 鍵運用](secrets.md): rekey，Nebula 証明書，ホスト鍵ローテーション
- [ネットワーク構成](../architecture/network.md): Nebula IP 割り当て台帳
- [非常用アクセスと緊急復旧](emergency-access.md): Nebula 不通時の帯域外アクセスと緊急復旧
