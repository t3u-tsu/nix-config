# GCP フェイルオーバー運用 (torii-chan-gcp)

拠点T の物理 SBC (`torii-chan-sbc`) が停止・到達不能になった場合，Google Cloud 大阪リージョン (`asia-northeast2-a`) の待機 VM (`torii-chan-gcp`) へ手動 (`just gcp`) または Cloudflare Worker の自動処理で切り替える．通常時は VM を `TERMINATED` で待機させ，課金をブートディスク分のみに抑える．

必要な権限と認証:

- GCP プロジェクト編集権限: `gcloud auth application-default login`
- Cloudflare DNS 編集権限: `cf auth login` (非対話実行時は環境変数 `CLOUDFLARE_API_TOKEN`)

OpenTofu のリソース定義と初期構築は [terraform/README.md](../../terraform/README.md)，Worker のエンドポイント・認証・状態仕様は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

## 状態確認

```bash
just gcp status
```

- `ADMIN_TOKEN` が利用可能な場合は，Worker の統合リアルタイムビュー (SBC / GCP のライブメトリクス，Cloudflare DNS 同期状態 (`PROD_DOMAINS`, `SBC_DNS_HOST`, `GCP_DNS_HOST`)，切替・復帰カウントダウン，直近イベント) に加えて公開 DNS (`1.1.1.1`) の解決結果を一覧表示する．
- 未認証時は `gcloud` による GCE インスタンス状態・エフェメラル IP と公開 DNS (`torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`, `torii-chan-sbc.t3u.uk`, `torii-chan-gcp.t3u.uk`) の解決結果のみを表示する．
- フェイルオーバー後と切り戻し後の双方で実行し，インスタンス状態と解決先 IP の整合を確認する．

## 手動フェイルオーバー

```bash
# GCE VM を起動し，本番 A レコードと torii-chan-gcp.t3u.uk を VM の外部 IPv4 へ切替
just gcp up

# 非対話実行時は環境変数で Cloudflare の認証を渡す
CLOUDFLARE_API_TOKEN="<token>" just gcp up
```

- SBC (`torii-chan-sbc`, `10.115.64.1`) と GCP VM (`torii-chan-gcp`, `10.115.64.2`) は独立した Nebula ノード (`gateway` グループ) であり，それぞれ `torii-chan-sbc.t3u.uk:4242` と `torii-chan-gcp.t3u.uk:4242` を Lighthouse/Relay の endpoint として広報する．
- 両者は固有の証明書・ノード鍵・IP を持ち，Nebula クライアントは `static_map` を 30 秒間隔で再解決するため，公開先が入れ替わっても Nebula 設定の変更は不要である．
- `just gcp up` は GCE VM 起動後に本番 A レコードと `torii-chan-gcp.t3u.uk` を VM の外部 IPv4 へ更新する．Worker も同じくフェイルオーバー中 (`FAILOVER` / `failing_over`) の起動・GCP エージェント接続・ping 再試行時に `torii-chan-gcp.t3u.uk` を更新する (`NORMAL` 時の `--skip-dns` ウォームアップでは更新しない)．
- Cloudflare Tunnel はホストごとに独立し，SBC は `torii-chan-sbc-cf`，GCP VM は `torii-chan-gcp-cf` で接続する．
- 公開 A レコードが分裂して 2 台のゲートウェイへ DNAT が分散するのを避けるため，検証時 (`--skip-dns`) を除き両者を同時に公開稼働させないこと．
- `--skip-dns` 未指定時は，DNS 更新後に Worker のモードを `FAILOVER` へ自動同期する．

## 切り戻し

拠点T の SBC が復旧したら切り戻す．課金停止とスプリットブレイン防止のため，先に GCE VM を停止してから本番 DNS を `torii-chan-sbc.t3u.uk` の解決先 IP へ復元し，`torii-chan-gcp.t3u.uk` の A レコードを `192.0.2.1` (RFC 5737 `TEST-NET-1`, TTL 60 秒) へパークする．レコード削除で発生する Cloudflare の 1800 秒 SOA NXDOMAIN ネガティブキャッシュによるフェイルオーバー時の名前解決遅延を避けつつ，解放済みエフェメラル IP への Nebula プローブを防ぐ．

```bash
just gcp down

# torii-chan-sbc.t3u.uk を解決できない場合は戻し先 IP を明示指定
just gcp down --ip <SBC_WAN_IP>
```

- `--skip-dns` 未指定時は，DNS 復元後に Worker のモードを `NORMAL` へ自動同期する．
- 切り戻し直後に Cloudflare API へ到達できない場合，Worker の自動切り戻しでは 15 秒間隔の Durable Object Alarm 再試行で復旧する (手動 `just gcp down` が DNS 更新で失敗した場合は再実行する)．
- 拠点T LAN 内で [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) を有効化したホストは，`/etc/hosts` で `torii-chan.t3u.uk` と `torii-chan-sbc.t3u.uk` を `192.168.0.128` に固定するため DNS 切替に追従しない．

## OS イメージ更新

`torii-chan-gcp` の設定変更や NixOS アップグレードはイミュータブルなイメージ差し替えで適用する．新しいブートディスクは初回起動時に Secret Manager から SSH ホスト鍵を取得して自動再起動するため，DNS 切替なしで 1 回ウォームアップ起動する．

```bash
just gcp deploy-image
just gcp up --skip-dns
just gcp status
ssh torii-chan-gcp-cf
just gcp down --skip-dns
```

- VM のシリアルポートは `serial-port-enable = "FALSE"` で無効化しているため，ウォームアップ完了確認は Worker の `/health`，`just gcp status`，`ssh torii-chan-gcp-cf` で行う．デバッグ時のみ一時的に有効化して `gcloud compute instances get-serial-port-output` を利用する．

  ```bash
  gcloud compute instances add-metadata torii-chan-gcp --zone=asia-northeast2-a --metadata=serial-port-enable=TRUE
  ```
- VM 再作成を伴う OpenTofu 適用は手動の `boot_image` 編集を行わず，必ず `just gcp deploy-image` を経由する．
- `just gcp deploy-image` は適用前に `autoFailover: false` (3600 秒の安全用自動復帰 TTL 付き) を設定し，処理終了時に `true` へ戻す．
- `HEARTBEAT_TOKEN`, `METRICS_TOKEN`, `torii-chan-ssh-host-key` をローテーションした場合も，必要に応じた `just secret rekey` の後に同じ手順で再デプロイ・ウォームアップする．

## 自動フェイルオーバーの制御

```bash
# 現在のモードと autoFailover スイッチの確認
just gcp auto status

# 一時停止・再開 (cf deploy 不要で即時反映)
just gcp auto off
just gcp auto on
```

- `just gcp auto` / `up` / `down` / `deploy-image` は環境変数 `ADMIN_TOKEN` または [secrets/master/services/heartbeat/admin_token.env.age](../../secrets/master/services/heartbeat/admin_token.env.age) から管理トークンを読み込む．
- 対話端末では Bitwarden のロック解除プロンプトを表示するため，事前の `just secret unlock` は不要 (非対話環境では `ADMIN_TOKEN` または `BW_SESSION` を指定する)．
- Worker 側にも `cf workers secrets update ADMIN_TOKEN` で同一トークンを設定しておく．
- Discord Bot (`/torii`) のスラッシュコマンド登録・更新手順は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

## Worker パラメータ

自動フェイルオーバーの閾値・監視周期は次の表を基準とする．エンドポイント，Durable Objects の状態仕様，シークレット一覧は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

| 項目 | 設定値 | 挙動 |
| :--- | :--- | :--- |
| エージェント常駐接続 | SBC `10s` / GCP `30s` ping/pong | `torii-chan-agent.service` が Worker へ常駐 WSS 接続を維持 (`my.services.gateway.heartbeat.interval` = `10s`, `metrics.interval` = `30s`)．SBC (`role=sbc`) は 10 秒間隔の ping/pong で死活・DDNS・メトリクス応答を行い，GCP (`role=gcp`) は 30 秒間隔のまま稼働中のみメトリクス応答と `torii-chan-gcp.t3u.uk` の DDNS 更新 (接続時・ping 再試行時) を行い死活判定には関与しない |
| Worker 監視方式 | イベント駆動 (DO Alarm Watchdog，Cron なし) | WebSocket 切断検知・閾値到達時に Durable Object Alarm で評価し，遷移中は 15 秒間隔で再試行 |
| 障害判定 | `FAILOVER_AFTER_SEC = 30` (30 秒) | SBC の WebSocket 切断・無応答が 30 秒継続すると `FAILOVER` へ移行し，GCE VM を起動して本番 A レコードと `torii-chan-gcp.t3u.uk` を切替 |
| 復帰判定 | `FAILBACK_STABLE_SEC = 300` (5 分) | `FAILOVER` 中に SBC 接続が 5 分間継続すると GCE VM を停止し，本番 A レコードを SBC IP へ復元して `torii-chan-gcp.t3u.uk` を `192.0.2.1` (RFC 5737 `TEST-NET-1`, TTL 60 秒) へパークし，`NORMAL` へ復帰 |
| 自動実行スイッチ | `autoFailover` (既定 `true`) | `false` 中は Alarm による閾値判定を停止し，`just gcp auto on\|off` や `/torii auto <enabled>` で即時切替 (`autoResumeSec` 指定時は期限後に Alarm で自動復帰) |

閾値を短縮する場合は，先に SBC の ping 間隔を 10 秒へ変更してデプロイし，その後 Worker の `FAILOVER_AFTER_SEC` を 30 秒へ下げる．逆順では SBC の ping 間隔 (30 秒) に対して閾値 (30 秒) が不足し，正常動作中の SBC を障害と判定する．

## セキュリティと認証情報の運用

### Cloudflare WAF と Rate Limiting

Cloudflare Free プランの Rate Limiting と WAF カスタムルールを `http.host eq "099102.xyz"` に限定して設定し，本公開ドメイン `t3u.uk` へ影響させない．`http.host eq "099102.xyz"` に限定することで，同一ゾーン内の非常用 SSH Tunnel 用サブドメイン (`torii-chan-sbc.099102.xyz`, `torii-chan-gcp.099102.xyz`) をルールのブロック対象から除外する．

| ルール | 条件 | 動作 |
| :--- | :--- | :--- |
| Rate Limiting | `http.host eq "099102.xyz"` で同一 IP から 10 秒間に 30 リクエスト | 10 秒間ブロック |
| WAF カスタムルール | `http.host eq "099102.xyz"` かつメソッドが `GET` / `POST` 以外，またはパスが `starts_with` で `/torii-chan` と `/discord` のいずれにも一致しない | ブロック |

### GCP_SA_KEY の運用

Workload Identity Federation (WIF) は採用していない．Cloudflare Workers に標準の OIDC トークン発行機能がないためである．`torii-chan-watcher` サービスアカウントの権限を VM の電源操作権限 3 つ (`compute.instances.get`, `compute.instances.start`, `compute.instances.stop`) に限定しており，静的な `GCP_SA_KEY` を利用しても影響範囲を抑えられる．

`GCP_SA_KEY` は年次および漏えいが疑われる場合に `just gcp rotate-watcher-key` (`scripts/gcp/rotate-watcher-key.ysh`) でローテーションする．アップロード後の Worker 検証に失敗した場合や，ロック解除されたトークンがなく検証を実行できない場合，スクリプトは旧キーを保持する．この場合に旧キーを削除するには，`--skip-verify` を明示して検証を省略するか，別途 `just gcp status` で新キーの認証を確認した後に手動で削除する．

## 運用上の注意

- `torii-chan-gcp` は [hosts/torii-chan-gcp/default.nix](../../hosts/torii-chan-gcp/default.nix) の独立ホスト (`networking.hostName = "torii-chan-gcp"`) であり，Nebula IP `10.115.64.2`，固有の証明書・ノード鍵，`gateway` グループを持つ．`just gcp deploy-image` でイメージを差し替えてデプロイする．
- `programs.ssh.knownHosts` は SSH 公開鍵を Nix で固定し，`10.115.64.1`，`torii-chan-sbc.internal`，`torii-chan-sbc.099102.xyz` に SBC の鍵のみ，`10.115.64.2`，`torii-chan-gcp.internal`，`torii-chan-gcp.099102.xyz` に GCP VM の鍵のみ，共有エイリアス `torii-chan.internal` に双方の鍵を登録する．専用 Tunnel の利用や `ssh torii-chan` の切替では `ssh-keygen -R` による `known_hosts` 更新は不要である．
- SBC と GCP VM はそれぞれ独立した Nebula IP・`.internal` 名・専用 Tunnel を持つため，フェイルオーバー中も `torii-chan-sbc-cf` で SBC へ，`torii-chan-gcp-cf` で GCP VM へホスト鍵検証を通過して接続できる．帯域外アクセス経路の詳細は [非常用アクセスと緊急復旧](emergency-access.md) を参照する．
- 全ホストが `/etc/nixos-config-name` を出力し，`scripts/deploy/deploy.ysh` はリモートデプロイ前に `uname -m` と `/etc/nixos-config-name` の双方を検証する．SBC の `torii-chan-sbc-hdd` と `torii-chan-sbc-sd` など同一物理機の複数構成を取り違えたデプロイを防ぐ．

## 関連ドキュメント

- [目次](../README.md)
- [非常用アクセスと緊急復旧](emergency-access.md): SBC / GCP の専用 Tunnel と帯域外 SSH 接続
- [ネットワーク構成](../architecture/network.md): マルチサイト構成と DNS・フェイルオーバー設計
- [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md): Worker のエンドポイント，Durable Objects 状態仕様，シークレット一覧
- [terraform/README.md](../../terraform/README.md): OpenTofu リソース定義と初期構築ワークフロー
