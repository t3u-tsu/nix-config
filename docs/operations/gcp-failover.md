# GCP フェイルオーバー運用 (torii-chan-gcp)

拠点T の物理 SBC (`torii-chan`) が停止・到達不能になった場合，Google Cloud 大阪リージョン (`asia-northeast2-a`) の待機 VM (`torii-chan-gcp`) へ手動 (`just gcp`) または Cloudflare Worker の自動処理で切り替える．通常時は VM を `TERMINATED` で待機させ，課金をブートディスク分のみに抑える．

必要な権限と認証:

- GCP プロジェクト編集権限: `gcloud auth application-default login`
- Cloudflare DNS 編集権限: `cf auth login` (非対話実行時は環境変数 `CLOUDFLARE_API_TOKEN`)

OpenTofu のリソース定義と初期構築は [terraform/README.md](../../terraform/README.md)，Worker のエンドポイント・認証・状態仕様は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

## 状態確認

```bash
just gcp status
```

- `ADMIN_TOKEN` が利用可能な場合は，Worker の統合リアルタイムビュー (SBC / GCP のライブメトリクス，Cloudflare DNS 同期状態，切替・復帰カウントダウン，直近イベント) に加えて公開 DNS (`1.1.1.1`) の解決結果を一覧表示する．
- 未認証時は `gcloud` による GCE インスタンス状態・エフェメラル IP と公開 DNS (`torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`, `torii-chan-sbc.t3u.uk`) の解決結果のみを表示する．
- フェイルオーバー後と切り戻し後の双方で実行し，インスタンス状態と解決先 IP の整合を確認する．

## 手動フェイルオーバー

```bash
# GCE VM を起動し，本番 A レコード (torii-chan.t3u.uk, mc.t3u.uk, *.mc.t3u.uk) を VM の外部 IPv4 へ切替
just gcp up

# 非対話実行時は環境変数で Cloudflare の認証を渡す
CLOUDFLARE_API_TOKEN="<token>" just gcp up
```

- 物理 SBC と GCP VM は `my.networking.nebula.nodeName = "torii-chan"` により Nebula IP (`10.0.0.1`)，証明書，ノード鍵を当面共有する．Nebula 層の独立化は次の変更で行う．
- Cloudflare Tunnel はホストごとに独立し，SBC は `torii-chan-sbc-cf`，GCP VM は `torii-chan-gcp-cf` で接続する．
- Nebula IP の二重化を避けるため，検証時 (`--skip-dns`) を除き両者を同時に稼働させないこと．
- `--skip-dns` 未指定時は，DNS 更新後に Worker のモードを `FAILOVER` へ自動同期する．

## 切り戻し

拠点T の SBC が復旧したら切り戻す．課金停止とスプリットブレイン防止のため，先に GCE VM を停止してから本番 DNS を `torii-chan-sbc.t3u.uk` の解決先 IP へ復元する．

```bash
just gcp down

# torii-chan-sbc.t3u.uk を解決できない場合は戻し先 IP を明示指定
just gcp down --ip <SBC_WAN_IP>
```

- `--skip-dns` 未指定時は，DNS 復元後に Worker のモードを `NORMAL` へ自動同期する．
- 切り戻し直後に Cloudflare API へ到達できない場合，Worker の自動切り戻しでは 15 秒間隔の Durable Object Alarm 再試行で復旧する (手動 `just gcp down` が DNS 更新で失敗した場合は再実行する)．
- 拠点T LAN 内で [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) を有効化したホストは，`/etc/hosts` で `torii-chan.t3u.uk` を `192.168.0.128` に固定するため DNS 切替に追従しない．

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
| エージェント常駐接続 | `30s` ping/pong | `torii-chan-agent.service` が Worker へ常駐 WSS 接続を維持 (`my.services.gateway.heartbeat.interval` / `metrics.interval`)．SBC (`role=sbc`) は死活・DDNS・メトリクス応答，GCP (`role=gcp`) は稼働中のみメトリクス応答し死活・DDNS 非関与 |
| Worker 監視方式 | イベント駆動 (DO Alarm Watchdog，Cron なし) | WebSocket 切断検知・閾値到達時に Durable Object Alarm で評価し，遷移中は 15 秒間隔で再試行 |
| 障害判定 | `FAILOVER_AFTER_SEC = 90` (90 秒) | SBC の WebSocket 切断・無応答が 90 秒継続すると `FAILOVER` へ移行し，GCE VM を起動して本番 A レコードを切替 |
| 復帰判定 | `FAILBACK_STABLE_SEC = 300` (5 分) | `FAILOVER` 中に SBC 接続が 5 分間継続すると GCE VM を停止し，本番 A レコードを SBC IP へ復元して `NORMAL` へ復帰 |
| 自動実行スイッチ | `autoFailover` (既定 `true`) | `false` 中は Alarm による閾値判定を停止し，`just gcp auto on\|off` や `/torii auto <enabled>` で即時切替 (`autoResumeSec` 指定時は期限後に Alarm で自動復帰) |

## 運用上の注意

- `torii-chan-gcp` は `hosts/torii-chan-gcp/` の独立ホスト (`networking.hostName = "torii-chan-gcp"`) だが，段階 1 では `my.networking.nebula.nodeName = "torii-chan"` により Nebula IP (`10.0.0.1`)，証明書，ノード鍵を `torii-chan` と共有する．
- `programs.ssh.knownHosts` は SSH 公開鍵を Nix で固定し，`10.0.0.1`，`torii-chan.internal`，`torii-chan-sbc.099102.xyz` に SBC の鍵のみ，`torii-chan-gcp.099102.xyz` に GCP VM の鍵のみを登録する．専用 Tunnel の利用では `ssh-keygen -R` による `known_hosts` 更新は不要である．
- フェイルオーバー中の `10.0.0.1` と `torii-chan.internal` は SBC の鍵のみを固定するためホスト鍵検証に失敗する．GCP VM へ SSH する場合は `torii-chan-gcp-cf` を使う．帯域外アクセス経路の詳細は [非常用アクセスと緊急復旧](emergency-access.md) を参照する．
- 全ホストが `/etc/nixos-config-name` を出力し，`scripts/deploy/deploy.ysh` はリモートデプロイ前に `uname -m` と `/etc/nixos-config-name` の双方を検証する．`torii-chan.internal` (`10.0.0.1`) の稼働先が SBC と GCP VM で入れ替わっても誤ったホストへのデプロイを防ぐ．

## 関連ドキュメント

- [目次](../README.md)
- [非常用アクセスと緊急復旧](emergency-access.md): SBC / GCP の専用 Tunnel と帯域外 SSH 接続
- [ネットワーク構成](../architecture/network.md): マルチサイト構成と DNS・フェイルオーバー設計
- [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md): Worker のエンドポイント，Durable Objects 状態仕様，シークレット一覧
- [terraform/README.md](../../terraform/README.md): OpenTofu リソース定義と初期構築ワークフロー
