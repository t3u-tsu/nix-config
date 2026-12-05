# シークレット & 鍵運用

agenix-rekey による暗号化シークレットの実行手順と鍵モデル．コマンドは [justfile](../../justfile) の `just secret <recipe>` で実行する (`just --list secret` で一覧)．

---

## 1. 鍵モデルとメモリ境界

| 対象 | パス・保管先 | 用途・Git 管理 |
| :--- | :--- | :--- |
| Master age 鍵 | Bitwarden (`nix-config/agenix-master-key`) → 作業時のみ `/run/agenix-master/master-key.txt` (`chmod 0400`) | マスター定義の復号と再暗号化 (Git 管理外) |
| マスター定義 | `secrets/master/` | Master 公開鍵で暗号化した定義ファイル群 (Git 管理) |
| 再暗号化済みファイル | `secrets/rekeyed/hosts/<hostname>/`, `secrets/rekeyed/home/<hostname>/<username>/` | 各ホスト SSH 鍵・ユーザー SSH 鍵で再暗号化 (Git 管理・CI 純粋ビルド用) |
| 実行時復号先 | `/run/agenix/` (RAM 上) | 各ホスト起動時の復号先 |

- `/run/agenix-master` は [nixos/security/agenix.nix](../../nixos/security/agenix.nix) が `noswap` 付き tmpfs でマウントし，tmpfs 以外への展開は `AGENIX_MASTER_KEY_DIR_ALLOW_UNSAFE=1` がない限り拒否する．
- 操作スクリプト ([scripts/secrets/lib/bitwarden.ysh](../../scripts/secrets/lib/bitwarden.ysh)) は systemd user scope (`MemorySwapMax=0`) で実行し，秘密鍵とセッショントークンをスワップにもディスクにも書き出さない．
- `trap` (EXIT/INT/TERM/HUP/QUIT) により，一時ファイルは正常終了・エラー・シグナル割り込みのいずれでも即時削除する．

## 2. 日常操作

### 作業セッション (unlock / lock)

```bash
just secret unlock    # Bitwarden を解錠し，セッションをインメモリ常駐エージェントへ保持
just secret rekey     # 以降のコマンドは export BW_SESSION=... なしでセッションを自動再利用
just secret lock      # エージェントを終了してメモリを消去し，保管庫をロック
```

セッショントークンはファイルシステム (tmpfs を含む) へ書き出されず，エージェントプロセスのヒープメモリのみに保持される．15 分無操作でメモリをゼロクリアして終了し `bw lock` を発行する (コマンド実行のたびに延長，`AGENIX_BW_SESSION_TTL` で変更)．

### マスターファイルの編集と再暗号化 (edit / rekey)

```bash
just secret edit secrets/master/services/ddns/cloudflare_api.env.age # 復号して編集
just secret rekey         # 変更を全ホスト・全ユーザーの鍵で再暗号化して反映
just secret rekey --force # キャッシュを無視して全ホストを強制的に再暗号化
```

`rekey` ([scripts/secrets/rekey.ysh](../../scripts/secrets/rekey.ysh)) は再暗号化不要なホストの成果物をキャッシュし，引数をそのまま `agenix rekey` へ渡す．ホスト公開鍵の再登録直後などキャッシュの前提が壊れた場合は `--force` を使う．

### 平文ステージングの取り込み (apply-staging)

外部クレデンシャルを追加する場合は，`secrets/master/` と同じパス構造で平文を `.secrets-staging/` ([.gitignore](../../.gitignore) 対象) に置き，暗号化後に `shred` で破棄する．Master 鍵を持たない環境からの取り込み経路として分離している．

```bash
mkdir -p .secrets-staging/hosts/<hostname>
echo -n "<password_hash>" > .secrets-staging/hosts/<hostname>/user_password_hash
just secret apply-staging --dry-run   # 取り込み計画の事前検証
just secret apply-staging             # 暗号化，shred 破棄，rekey を一括実行
```

### ユーザーパスワードの設定 (set-host-password)

root パスワードは廃止しており，ログイン資格情報は `user_password_hash` (yescrypt) に一本化している．メモリ内でハッシュを生成して暗号化する．

```bash
just secret set-host-password --all      # 全ホスト一括 (ホスト毎に個別ソルト)
just secret set-host-password <hostname> # 特定ホストのみ
just secret rekey
```

### ユーザー SSH 鍵の復元とバックアップ (ssh-restore / ssh-backup)

作業端末の `~/.ssh/id_ed25519` を Bitwarden の `nix-config/ssh/<hostname>` と同期する．

```bash
just secret ssh-restore   # Bitwarden から ~/.ssh/id_ed25519 を復元
just secret ssh-backup    # ~/.ssh/id_ed25519 を Bitwarden へ登録・更新
```

- 既存鍵と内容が異なる場合は対話確認 (`[y/N]`) を求める (`--force` で確認なし上書き)．
- `ssh-restore` は旧 `sops-nix` 時代のシンボリックリンク (`~/.ssh/id_ed25519 -> /run/secrets/...`) を実ファイルへ置き換え，自ホスト実行時は `agenix.service` と `import-gpg-key.service` を再起動して home-manager シークレットを即時復号する．
- `ssh-backup` は上書き時に新アイテムを作成したうえで旧アイテムをゴミ箱へ移動する．

### 検証と診断 (doctor)

```bash
just secret doctor        # CLI ツール，Master 識別子，Bitwarden 接続，hostPubkey 一致を検査
sudo ls -la /run/agenix/  # 対象ホストでシークレットが RAM 上へ復号されていることを確認
sudo systemctl status agenix.service
```

`agenix.service` が失敗する場合は，`age.rekey.hostPubkey` と実機のホスト公開鍵の不一致，または `just secret rekey` の未実行を疑う．

## 3. 低頻度操作

### Nebula 証明書の発行と CA ローテーション

| 対象 | 保管先 | 備考 |
| :--- | :--- | :--- |
| ルート CA 秘密鍵 | 運用者オフライン環境 (`~/.nebula-ca/ca.key`)，DR 用バックアップは Bitwarden (`nix-config/nebula-ca/ca.key`) | リポジトリや稼働ホストへ配置しない |
| 公開証明書 `ca.crt` | [nixos/networking/nebula/ca.crt](../../nixos/networking/nebula/ca.crt) | 機密性がないため平文コミット (有効期間 10 年) |

ノード証明書の発行と取り込み:

```bash
CA_DIR="${CA_DIR:-$HOME/.nebula-ca}"
nebula-cert sign -name "<hostname>" -networks "10.0.0.X/24" -groups "mgmt" \
  -ca-crt "$CA_DIR/ca.crt" -ca-key "$CA_DIR/ca.key" \
  -out-crt "$CA_DIR/<hostname>.crt" -out-key "$CA_DIR/<hostname>.key"
just nebula import-secrets "$CA_DIR"   # 証明書の配置とノード秘密鍵の暗号化
just secret rekey
```

CA の再作成は `just nebula rotate-ca` ([scripts/nebula/rotate-ca.ysh](../../scripts/nebula/rotate-ca.ysh)) で新 CA と全ノードの証明書・鍵を一括生成し，同様に `import-secrets` → `rekey` で反映する．ノードの失効は `pki.blocklist` へ証明書を登録して各ホストの Nebula 設定へ反映する．

### ホスト鍵のローテーションと GCP 鍵の分離

- OS 再インストール等で SSH ホスト鍵が変わった場合は，`/etc/ssh/ssh_host_ed25519_key.pub` の公開鍵を `hosts/<hostname>/default.nix` の `age.rekey.hostPubkey` へ反映し，`just secret rekey` を実行する．`secrets/rekeyed/hosts/<hostname>/` が再暗号化され，旧ホスト鍵での復号権限は失効する．
- GCP VM `torii-chan-gcp` の SSH ホスト鍵は物理 SBC と別鍵にし，GCP Secret Manager (`torii-chan-ssh-host-key`) に永続保管する．公開鍵を [hosts/torii-chan/gcp.nix](../../hosts/torii-chan/gcp.nix) へ設定して `secrets/rekeyed/hosts/torii-chan-gcp/` へ再暗号化するため，VM 再作成のたびに rekey せず既存の再暗号化ファイルをそのまま使える (手順は [GCP フェイルオーバー運用手順](gcp-failover.md))．

### ホストの失効

ホストを完全に撤退させる場合の手順:

1. `hosts/<hostname>/` を削除し，[flake/hosts.nix](../../flake/hosts.nix) の `fleet` から該当エントリを削除する．
2. [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix) の `nodes` から該当ホストを削除する ([scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh) が同じ値を読む)．
3. `secrets/master/hosts/<hostname>/`, `secrets/rekeyed/hosts/<hostname>/`, `secrets/rekeyed/home/<hostname>/` を削除する．
4. `just secret rekey` を実行する．破棄ホスト向けの再暗号化ファイルが消え，旧ホスト鍵による復号は以降できない．

### デスクトップキーリング (oo7 と systemd-creds)

デスクトップ機 (`x1c7`, `BrokenPC`) の Secret Service 実装は `oo7-daemon` ([nixos/services/desktop/oo7.nix](../../nixos/services/desktop/oo7.nix)) である．`oo7-init-credential.service` が初回セッション起動時にランダム鍵を `~/.config/credstore.encrypted/oo7.keyring-encryption-password` へ自動封印するため，新規インストール時の手動登録は不要である．

gnome-keyring (`~/.local/share/keyrings/login.keyring`) からの引き継ぎ時，またはファームウェア更新等で TPM2 状態が変化した後に手動で再作成する場合のみ次を実行する．

```bash
# gnome-keyring からの移行時は初回 nixos-rebuild switch の前に退避
cp ~/.local/share/keyrings/login.keyring ~/.local/share/keyrings/login.keyring.bak-$(date +%Y%m%d)
mkdir -p ~/.config/credstore.encrypted
# TPM2 搭載機 (x1c7, BrokenPC) はホスト鍵と TPM2 の双方で封印
systemd-ask-password -n | systemd-creds encrypt --user --with-key=host+tpm2 \
  --name=oo7.keyring-encryption-password - \
  ~/.config/credstore.encrypted/oo7.keyring-encryption-password
# TPM2 非搭載機は --with-key=host+tpm2 を省略する (ホスト鍵 /var/lib/systemd/credential.secret で封印)
systemd-ask-password -n | systemd-creds encrypt --user \
  --name=oo7.keyring-encryption-password - \
  ~/.config/credstore.encrypted/oo7.keyring-encryption-password
```

クレデンシャルは systemd の `ImportCredential=` が取り込み PAM (`PAM_AUTHTOK`) を経由しないため，greetd + fprintd 併用環境でも指紋認証・パスワードログインの双方でキーリングが自動解錠される．解錠失敗の切り分けは [トラブルシューティング](../troubleshooting.md) を参照する．

### Minecraft ローカルシークレットのローテーション

`shosoin-tan` の Velocity 転送秘密鍵 (`/var/lib/minecraft/secrets/forwarding.secret`) と RCON パスワード (`/var/lib/minecraft/secrets/nitac23s-rcon.secret`) はループバック内のみで使用するため，暗号化シークレットへ登録せず `minecraft-secrets.service` が起動時に `openssl rand -hex 32` で生成する ([nixos/services/minecraft/default.nix](../../nixos/services/minecraft/default.nix))．ファイルを削除して利用ユニットを再起動すると，再生成と参照側設定の書き直しを一度に済ませられる．

```bash
# RCON パスワードのローテーション
sudo rm /var/lib/minecraft/secrets/nitac23s-rcon.secret
sudo systemctl restart minecraft-secrets.service minecraft-server-nitac23s.service minecraft-discord-bridge.service
# 転送秘密鍵のローテーション
sudo rm /var/lib/minecraft/secrets/forwarding.secret
sudo systemctl restart minecraft-secrets.service minecraft-server-velocity.service minecraft-server-lobby.service minecraft-server-nitac23s.service
```

---

## 関連ドキュメント

- [目次](../README.md): 設計・運用ドキュメント一覧
- [新規ホスト追加手順](adding-a-host.md): ホスト鍵生成と初回シークレット登録
- [ネットワーク構成](../architecture/network.md): Nebula IP 割り当て台帳とグループ設計
- [GCP フェイルオーバー運用手順](gcp-failover.md): `torii-chan-gcp` の専用ホスト鍵登録
- [非常用 SSH アクセス](emergency-access.md): `emergency_ssh_token` の使う先
- [トラブルシューティング](../troubleshooting.md): 復号失敗・鍵不一致時の切り分け
