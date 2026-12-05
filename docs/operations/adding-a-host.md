# 新規ホスト追加手順

新規マシンへ NixOS を導入し，ホスト鍵・シークレット・Nebula を設定してフリートへ参加させる実行手順．Nebula IP は [ネットワーク構成](../architecture/network.md) の台帳で `10.0.0.0/24` 内の空きアドレスを確認して割り当てる．

---

## 1. ディスクの準備とホスト鍵の生成 (対象機)

agenix-rekey は対象機の SSH ホスト鍵でシークレットを暗号化するため，インストール前にホスト鍵を生成する．ホスト鍵は対象ディスクへ書き込むため，先にパーティショニングとマウントを済ませる．NixOS 公式の minimal インストーラ USB で起動し，実機コンソールまたは `ssh root@<target-ip>` で作業する．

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

`findmnt /mnt` で対象ディスクが `/mnt` へマウントされていることを確認する．`init-host-key.sh` は `/mnt` がマウントポイントでない場合に中断する．

```bash
git clone https://github.com/t3u-tsu/nix-config.git
cd nix-config
sudo ./scripts/install/init-host-key.sh
```

[scripts/install/](../../scripts/install/) のスクリプトは `.sh` ラッパーと `.ysh` 本体の 2 層構造である．minimal インストーラ ISO に `ysh` が無いため，ラッパーが必要ツールを確認し，不足時は `nix-shell` で一時導入してから本体を実行する．`ysh` がある環境では `.ysh` を直接実行できる．`/mnt/etc/ssh/ssh_host_ed25519_key` が既に存在する場合は再生成せず，公開鍵のみ再表示する．表示された公開鍵は次の手順で SSH 経由で自動取得する．

## 2. ホスト定義の作成 (作業機)

```bash
git fetch origin main
git worktree add -b feat/add-<hostname> .worktrees/add-<hostname>/main origin/main
ln -sf ~/nix-config/.pre-commit-config.yaml .worktrees/add-<hostname>/main/.pre-commit-config.yaml
cd .worktrees/add-<hostname>/main
cp -r hosts/_template hosts/<hostname>
sed -i 's/HOSTNAME/<hostname>/g' hosts/<hostname>/default.nix
```

対象機から SSH 経由でハードウェア構成とホスト公開鍵を取得する．

```bash
ssh root@<target-ip> "nixos-generate-config --root /mnt --dir /tmp && cat /tmp/hardware-configuration.nix" > hosts/<hostname>/hardware.nix
TARGET_PUBKEY=$(ssh root@<target-ip> "cat /mnt/etc/ssh/ssh_host_ed25519_key.pub")
sed -i "s|# age.rekey.hostPubkey = \"SSH_HOST_PUBKEY\";|age.rekey.hostPubkey = \"$TARGET_PUBKEY\";|" hosts/<hostname>/default.nix
```

`hosts/<hostname>/hardware.nix` のデバイスパスを `/dev/disk/by-id/` へ置き換えるなど，必要に応じて調整する．`hosts/<hostname>/services/nebula.nix` は個別調整が必要な場合のみ触る (`my.networking.nebula.enable = true` で [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix) の設定が自動適用される)．

[flake/hosts.nix](../../flake/hosts.nix) の `fleet` へエントリを追加する．SBC の制約は `profile` ではなく `extraModules` で扱い，同一ロールを複数の起動媒体で運用する場合は `variants` に列挙する ([設計メモ](../architecture/design-notes.md))．続いて [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix) の `nodes` へ，割り当て IP の第 4 オクテットと一致させた `octet` で登録する．NixOS 設定と運用スクリプトの双方がこの値を読む．

```nix
# flake/hosts.nix (fleet)
<hostname> = {
  system = "x86_64-linux";
  profile = "tower-server";
};

# lib/nebula-fleet.nix (nodes)
<hostname> = mkNode X [ "mgmt" ];
```

## 3. シークレットの登録と再暗号化 (作業機)

root はパスワードを持たずロックされるため，一般ユーザーのみ設定する．Nebula ノード証明書の発行 (`-name "<hostname>", -networks "10.0.0.X/24", -groups "mgmt"`) と `emergency_ssh_token` の取り込み (Tunnel 作成は [非常用 SSH アクセス](emergency-access.md)) は，いずれも [シークレット & 鍵運用](secrets.md) の手順で実行する．

```bash
just secret set-host-password <hostname>
just secret rekey
```

`secrets/rekeyed/hosts/<hostname>/` に，当該マシンの SSH ホスト鍵で復号可能な暗号化ファイル群が生成される．`*-deploy_key.age` もここに含まれ，手順 5 で使用する．

## 4. 事前検証 (作業機)

Flake は Git 管理下のファイルのみを参照するため，変更をインデックスへ追加してから検証する．

```bash
git add -A
nix flake check --no-build
nix build .#nixosConfigurations.<hostname>.config.system.build.toplevel --no-link
```

検証が通ったらコミットし，`feat/add-<hostname>` ブランチをリモートへ push する．手順 5 の対象機はこのブランチを取得する．

## 5. インストール (対象機)

```bash
cd nix-config
git fetch origin feat/add-<hostname>
git switch feat/add-<hostname>
sudo ./scripts/install/setup-deploy-key.sh <hostname>
```

`setup-deploy-key.sh` は `/mnt/etc/ssh/ssh_host_ed25519_key` で `secrets/rekeyed/hosts/<hostname>/*-deploy_key.age` を復号し，`/root/.ssh/nix-config-private_deploy_key` と `github-nix-config-private` エイリアスを `~/.ssh/config` へ設定して，プライベートリポジトリの Flake 入力を取得できるようにする．インストーラ環境の `/root/.ssh` は RAM 上にあり再起動で消える．起動後のシステムでは [nixos/base/private-config.nix](../../nixos/base/private-config.nix) が `/etc/ssh/ssh_config` と `/etc/ssh/ssh_known_hosts` を管理する．

```bash
sudo nixos-install --no-root-passwd --flake .#<hostname>
sudo reboot
```

`--no-root-passwd` により root パスワードの対話設定を省略する．root はロックされたままで，ログインは一般ユーザー `t3u` で行う．

## 6. 事後確認

```bash
ping -c 3 10.0.0.X   # 別ノードから対象機の Nebula IP 宛に疎通確認
ssh t3u@10.0.0.X     # Nebula 経由の SSH ログイン
```

対象機上で `sudo ls -la /run/agenix/` を実行し，`user_password_hash`, `nebula_key`, `deploy_key` 等のシンボリックリンクが存在し，対象デーモンと root から読み取り可能なことを確認する．Nebula が不通の場合は [トラブルシューティング](../troubleshooting.md) を参照する．

---

## 関連ドキュメント

- [目次](../README.md) — 設計・運用ドキュメント一覧
- [シークレット & 鍵運用](secrets.md) — rekey，Nebula 証明書，ホスト鍵ローテーション
- [ネットワーク構成](../architecture/network.md) — Nebula IP 割り当て台帳
- [トラブルシューティング](../troubleshooting.md) — ビルド失敗・Nebula 不通時の復旧
