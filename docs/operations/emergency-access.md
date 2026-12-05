# 非常用 SSH アクセス (Cloudflare Tunnel)

Nebula メッシュ VPN の不通や Lighthouse 停止時に，各ホストで稼働する `cloudflared` が Cloudflare エッジへ張るアウトバウンド接続だけを利用して SSH 接続を確立する．ルータのポート開放や物理 LAN の状態に依存しない帯域外管理経路であり，Nebula 証明書の失効や WAN 側ファイアウォールの誤設定が発生しても到達できる．

## 仕組みと設定

対象は全ホスト (`torii-chan`, `sando-kun`, `kagutsuchi-sama`, `shosoin-tan`) で，各ホストが `<hostname>.099102.xyz` の Public Hostname を持つ．接続元の短縮エイリアス (`*-cf`) と ProxyCommand は [home/programs/ssh.nix](../../home/programs/ssh.nix) が定義する．サーバー側のトンネルと CA 登録は [nixos/services/emergency-ssh/default.nix](../../nixos/services/emergency-ssh/default.nix) (`my.services.emergencySsh`) が担い，Tunnel トークンを `secrets/master/hosts/<hostname>/emergency_ssh_token.age` から読み込む．タワーサーバープロファイル ([nixos/profiles/tower-server/default.nix](../../nixos/profiles/tower-server/default.nix)) は当該オプションを既定で有効化する．

## 新規ホストへの導入

Cloudflare Zero Trust ダッシュボード (Networks → Tunnels) で当該ホスト用の Tunnel を作成し，Public Hostname に `<hostname>.099102.xyz` (サービス `SSH -> localhost:22`) を設定する．発行された Tunnel Token を [シークレット & 鍵運用](secrets.md) の手順でシークレットへ登録する．

```bash
# 既存トークンの更新 (新規登録時は .secrets-staging/ 経由で取り込む)
just secret edit secrets/master/hosts/<hostname>/emergency_ssh_token.age
just secret rekey
```

設定反映後に `sudo systemctl status cloudflared-emergency-ssh.service` でデーモンの稼働を確認する．

## 認証の 3 層

レイヤー 1 として Cloudflare Access がメール OTP または SSO で管理者を認証し，未認証通信をエッジで遮断する．レイヤー 2 として Web ターミナル接続時にはエッジが Cloudflare SSH CA の短期クライアント証明書を発行し，ホスト側 `sshd` が `/etc/ssh/cloudflare_ca.pub` とプリンシパル設定 (`/etc/ssh/auth_principals/t3u`) で検証する．レイヤー 3 として PC CLI 接続時にはユーザー `t3u` の ED25519 公開鍵 (`~/.ssh/authorized_keys`) による認証を別途要求する．

## 接続手順

### PC CLI

```bash
# 短縮エイリアスで接続
ssh torii-chan-cf

# FQDN を直接指定して接続
ssh shosoin-tan.099102.xyz

# ~/.ssh/config に依存しない一時接続
ssh -o ProxyCommand="cloudflared access ssh --hostname torii-chan.099102.xyz" t3u@torii-chan.099102.xyz
```

接続元に `cloudflared` がない環境では `nix shell nixpkgs#cloudflared` で導入する (`nix develop` や `network-tools` 環境には同梱される)．初回接続時とトークン期限切れ時はブラウザが開き，Access 認証を通過するとターミナル側で SSH セッションが確立する．

### Web ブラウザ

1. スマートフォンまたは PC のブラウザで `https://<hostname>.099102.xyz` を開く (例: `https://torii-chan.099102.xyz`)．
2. Access 認証画面でメールアドレスを入力し，OTP または SSO 認証を通過する．
3. xterm.js ベースの Web ターミナル上でユーザー `t3u` の SSH セッションが自動起動する．PC を携行できない状況でも同じ復旧作業を実行できる．

## 短期証明書の有効期限 (3 分)

Cloudflare SSH CA が発行するクライアント証明書の有効期限は 3 分である．この制限は SSH ハンドシェイク (セッション確立) にのみ適用され，確立済みセッションは期限経過後も継続する．長時間の作業中に意図せず切断された場合は，再接続時に Access 認証が再度実行されるだけである．

## Nebula 障害発生時の復旧コマンド

Tunnel 経由でログインした後，次の切り分けと復旧を実行する．

```bash
# 1. Nebula サービスの状態確認と再起動
sudo systemctl status nebula@nebula0.service
sudo systemctl restart nebula@nebula0.service

# 2. ファイアウォール誤遮断の一時解除 (LAN SSH を許可)
sudo iptables -I INPUT -p tcp --dport 22 -j ACCEPT

# 3. 直前の健全な世代へのロールバック
sudo nixos-rebuild switch --rollback
```

Nebula の再起動後は `ping 10.0.0.X` でメッシュ内疎通を確認し，通常の `ssh <hostname>` (Nebula 経由) に戻せることを確かめる．ファイアウォールへ挿入した ACCEPT 規則は，復旧後に忘れずに削除する．

## Tunnel 経路自体が繋がらない場合の切り分け

LAN 内の別ホストや `ping 10.0.0.X` で対象機の電源と LAN 到達性を確認する．別ホストの `ssh <hostname>-cf` が通る場合は接続元の問題，全滅の場合はエッジ側または対象機の `cloudflared` が疑われる．Tunnel トークンの失効が疑われる場合は，対象機のコンソールまたは他経路で `cloudflared` の状態を確認する．

```bash
sudo systemctl status cloudflared-emergency-ssh.service
journalctl -u cloudflared-emergency-ssh.service -n 50
```

## GCP フェイルオーバー時の注意

フェイルオーバー稼働中は `torii-chan-cf` が待機 VM `torii-chan-gcp` へ接続される．両ノードは別個の SSH ホスト鍵を持つため，切替直後はホスト鍵不一致の警告が出る．`ssh-keygen -R torii-chan.099102.xyz` で古いエントリを削除してから再接続する (Nebula IP `10.0.0.1` への直接接続でも同様である)．切替と切り戻しの手順は [GCP フェイルオーバー運用](gcp-failover.md) を参照する．

## 関連ドキュメント

- [ドキュメント目次](../README.md)
- [GCP フェイルオーバー運用](gcp-failover.md) — 待機 VM (`torii-chan-gcp`) の切替・切り戻しと Tunnel 排他利用
- [バックアップと ZFS 保守](backup-and-zfs.md) — Restic リストアと ZFS プール復旧
- [シークレット & 鍵運用](secrets.md) — Tunnel トークンの暗号化登録と鍵ライフサイクル
- [トラブルシューティング](../troubleshooting.md) — Nebula 不通・SSH 遮断時の初動切り分け
