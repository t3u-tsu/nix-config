# 日常運用

依存更新，GC，カーネル更新，低メモリホストでのビルド回避，および Minecraft 運用 CLI の日常手順をまとめる (設定適用は [dev-workflow スキル](../../.agents/skills/dev-workflow/SKILL.md) に従う)．

## 依存更新

日次の自動更新は GitHub Actions ([.github/workflows/auto-update.yml](../../.github/workflows/auto-update.yml)) が実行する．

```bash
gh run list --workflow=auto-update.yml --limit 3
```

先行して手動更新する場合:

```bash
nvfetcher                  # nvfetcher.toml 管理のパッケージ更新
nix flake update           # flake inputs の一括更新
just update flake nixpkgs  # 特定 input のみ更新
nix flake check            # 検証
```

Flake は Git index に登録済みのファイルのみ評価するため，新規作成した `.nix` ファイルは `git add` してから評価する．

## ガベージコレクション

[nixos/base/nix.nix](../../nixos/base/nix.nix) が週次の 14 日経過自動 GC とビルド時のストア最適化 (`auto-optimise-store`) を定義する．ディスク逼迫時や即時クリーンアップが必要な場合のみ手動実行する．

```bash
# 14 日より前の世代を削除 (システム世代とユーザープロファイルの双方)
sudo nix-collect-garbage --delete-older-than 14d
nix-collect-garbage --delete-older-than 14d

just gc  # nh 経由で古い世代を削除 (既定は最新 1 世代を保持)

sudo nix-store --optimise
```

### 低容量マシンでの緊急回収

SBC やラップトップで容量が逼迫した場合は，現行世代を除く全世代を破棄する．

```bash
sudo nix-collect-garbage -d
nix-collect-garbage -d
sudo /run/current-system/bin/switch-to-configuration boot
```

## カーネル更新

カーネル更新には OS 再起動が必要となる．特権昇格プロセスの実行時間を最小化するため，事前ビルドとドライランを先に済ませる．

```bash
nix build .#nixosConfigurations.<hostname>.config.system.build.toplevel --no-link
nixos-rebuild dry-build --flake .#<hostname>
```

- `dry-build` の出力でカーネル更新の有無を確認する (`just build` / `just diff` は同等の `nh` ラッパー)．
- 適用と再起動は dev-workflow に従い，起動に失敗した場合はブートローダ (GRUB または extlinux) の世代選択画面で直前の正常世代を選択する．

## 低メモリホストでのビルド (OOM 回避)

`torii-chan` (物理 RAM 1 GB) でのローカルビルドは OOM Killer による強制終了 (`exit code 137`) を誘発する．作業機上でビルドを完結させ，適用のみ対象機で実行する．

```bash
nix build .#nixosConfigurations.torii-chan-hdd.config.system.build.toplevel --no-link

nixos-rebuild switch --flake .#torii-chan-hdd \
  --target-host t3u@10.0.0.1 \
  --build-host localhost \
  --sudo --ask-sudo-password \
  --option sandbox false --option filter-syscalls false
```

- Orange Pi Zero 3 (Allwinner H618) のカーネルは `user_namespaces` と `seccomp BPF` に未対応のため，SBC へのデプロイでは `--option sandbox false --option filter-syscalls false` の付与が必須である．
- ローカルビルドに切り替える場合は `--max-jobs 1 --cores 1` で並列度を絞る．

SBC プロファイル [nixos/profiles/sbc/default.nix](../../nixos/profiles/sbc/default.nix) は 4 GB の swapfile を定義する．swap が無効な状況では一時 swapfile を作成する．

```bash
sudo fallocate -l 4G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
```

## Minecraft・Discord Bridge 運用 CLI

`shosoin-tan` 上の Discord Bridge デーモン ([nixos/services/discord-bridge/default.nix](../../nixos/services/discord-bridge/default.nix)) は，UNIX ドメインソケット経由で運用クエリを受け付ける．

| 項目 | 仕様 |
| :--- | :--- |
| ソケットパス | `/run/minecraft-discord-bridge/bridge.sock` |
| アクセス権限 | Bridge プロセスの UID と `root` のみ (`SO_PEERCRED`) |
| リクエスト形式 | 1 行 1 件の v1 JSON (`{"v":1,"op":...}`) |
| レスポンス形式 | `data`, `result`, `error` のいずれかを含む 1 行 JSON |
| 招待トークン既定値 | 1 回限り (`max_uses: 0` で無制限，`ttl_days: 0` で無期限) |

実行例:

```bash
# デーモン状態の確認
echo '{"v":1,"op":"status"}' | sudo nc -U -N /run/minecraft-discord-bridge/bridge.sock

# 2 週間有効な 1 回限りの招待トークン発行
echo '{"v":1,"op":"invite.create","server":"nitac23s","name":"AdminTeam","ttl_days":14}' | sudo nc -U -N /run/minecraft-discord-bridge/bridge.sock

# Bedrock (Xbox) プレイヤーのホワイトリスト追加
echo '{"v":1,"op":"whitelist.add","server":"nitac23s","username":"Gamertag","bedrock":true}' | sudo nc -U -N /run/minecraft-discord-bridge/bridge.sock
```

利用可能な `op` 一覧:

| カテゴリ | `op` |
| :--- | :--- |
| 状態確認 | `status` |
| 招待トークン | `invite.create`, `invite.list`, `invite.revoke` |
| アカウント連携 | `links.list`, `links.unlink`, `links.set_join` |
| ホワイトリスト | `whitelist.list`, `whitelist.add`, `whitelist.remove` |

Minecraft サーバー間のローカルシークレット (`forwarding.secret`, `nitac23s-rcon.secret`) のローテーション手順は [シークレット・鍵管理](secrets.md) を参照する．

## 関連ドキュメント

- [ドキュメント目次](../README.md)
- [シークレット・鍵管理](secrets.md): 鍵・証明書・Minecraft ローカルシークレットのローテーション
- [バックアップと ZFS 保守](backup-and-zfs.md): Restic リストアと ZFS プール復旧
- [非常用 SSH アクセス (Cloudflare Tunnel)](emergency-access.md): Nebula 不通時の帯域外接続
- [トラブルシューティング](../troubleshooting.md): 起動失敗・緊急時復旧の初動切り分け
