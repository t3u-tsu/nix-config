# GCP フェイルオーバー運用 (torii-chan-gcp)

拠点T の物理 SBC (`torii-chan`) が停止・到達不能になった場合，Google Cloud 大阪リージョン (`asia-northeast2-a`) のオンデマンド待機 VM (`torii-chan-gcp`) へ手動 (`just gcp`) または Cloudflare Worker による自動フェイルオーバーで切り替える．通常時は VM を `TERMINATED` で待機させ，ブートディスク分のコストのみ発生させる．OpenTofu のリソース定義と Day 0/Day 1 の初期構築は [terraform/README.md](../../terraform/README.md) を，Worker のエンドポイント・認証・状態仕様は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

実行には GCP プロジェクト編集権限 (`gcloud auth application-default login`) と Cloudflare DNS 編集権限 (`cf auth login`，非対話実行時は `CLOUDFLARE_API_TOKEN`) が必要である．

## 状態確認

```bash
just gcp status
```

GCE インスタンスの状態・エフェメラル IP と，本番 DNS (`torii-chan.t3u.uk`, `mc.t3u.uk`, `torii-chan-sbc.t3u.uk`) の解決結果を一覧表示する．フェイルオーバー後と切り戻し後の双方で実行して，インスタンス状態と解決先 IP の整合を確認する．

## 手動フェイルオーバー

```bash
# GCE VM を起動し，本番 A レコード (torii-chan.t3u.uk, mc.t3u.uk, *.mc.t3u.uk) を VM の外部 IPv4 へ切替
just gcp up

# 非対話実行時は環境変数で Cloudflare の認証を渡す
CLOUDFLARE_API_TOKEN="<token>" just gcp up
```

物理 SBC と GCP VM は Nebula IP (`10.0.0.1`) と Cloudflare Tunnel トークンを排他共有する．検証時 (`--skip-dns`) を除き両者を同時に稼働させないこと．

## 切り戻し (STONITH)

拠点T の SBC が復旧したら切り戻す．課金停止とスプリットブレイン防止のため，スクリプトは先に GCE VM を停止 (STONITH) してから本番 DNS を `torii-chan-sbc.t3u.uk` の解決先 IP へ復元する．

```bash
just gcp down

# torii-chan-sbc.t3u.uk を解決できない場合は戻し先 IP を明示指定
just gcp down --ip <SBC_WAN_IP>
```

切り戻し直後に Cloudflare API へ到達できない場合，次回の Worker Cron 再試行が成功するまで本番 DNS が停止済み GCE の IP を指した状態で続く．拠点T LAN 内で [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) を有効化したホストは `/etc/hosts` で `torii-chan.t3u.uk` を `192.168.0.128` に固定するため，DNS 切替に追従しない．

## OS イメージ更新

`torii-chan-gcp` の設定変更や NixOS アップグレードはイミュータブルなイメージ差し替えで適用する．VM 再作成を伴う OpenTofu 適用は手動の `boot_image` 編集ではなく必ず `just gcp deploy-image` を経由する．新しいブートディスクは初回起動時に Secret Manager から SSH ホスト鍵を取得して自動再起動するため，DNS 切替なしで 1 回ウォームアップ起動し，シリアルコンソールを確認してから停止する．

```bash
just gcp deploy-image
just gcp up --skip-dns
gcloud compute instances get-serial-port-output torii-chan-gcp --zone=asia-northeast2-a
just gcp down --skip-dns
```

`HEARTBEAT_TOKEN`, `METRICS_TOKEN`, `torii-chan-ssh-host-key` をローテーションした場合も，必要に応じた `just secret rekey` の後に同様の再デプロイとウォームアップで反映する．

## 自動フェイルオーバーの制御

```bash
# 現在のモードと autoFailover スイッチの確認
just gcp auto status

# 一時停止・再開 (wrangler deploy 不要で即時反映)
just gcp auto off
just gcp auto on
```

`just gcp auto` / `up` / `down` / `deploy-image` は環境変数 `ADMIN_TOKEN` または [secrets/master/services/heartbeat/admin_token.env.age](../../secrets/master/services/heartbeat/admin_token.env.age) から管理トークンを読み込む．対話端末では Bitwarden のロック解除プロンプトをその場で表示するため，事前の `just secret unlock` は不要である (非対話環境では `ADMIN_TOKEN` または `BW_SESSION` を指定する)．Worker 側にも `wrangler secret put ADMIN_TOKEN` で同一トークンを設定しておく．

```bash
# Discord Bot (/torii) のスラッシュコマンドを登録・更新 (グローバル登録時は guildId を省略)
curl -fsS -X POST https://099102.xyz/torii-chan/discord/sync \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"applicationId":"<APP_ID>","guildId":"<GUILD_ID>"}'
```

## Worker パラメータ

自動フェイルオーバーと DDNS 更新の閾値・挙動は次の表が唯一の情報源である．エンドポイント仕様とシークレットの一覧は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

| 項目 | 設定値・挙動 |
| :--- | :--- |
| ハートビート送信 | 物理 SBC 上の `torii-chan-heartbeat.timer` が 30 秒間隔でシステムメトリクス同梱の `POST https://099102.xyz/torii-chan/ping` を送信 (`my.services.gateway.heartbeat.interval = "30s"`) |
| GCP メトリクス送信 | `torii-chan-gcp` 上の `torii-chan-metrics.timer` が稼働中 30 秒間隔で `POST https://099102.xyz/torii-chan/metrics` へメトリクスのみを送信 (`my.services.gateway.metrics.interval = "30s"`．死活判定・DDNS 更新には非関与) |
| 状態永続化 | Durable Objects (`FailoverState`, SQLite) にモード，`autoFailover` スイッチ，安全用自動復帰時刻，最終受信時刻，同期済み IP (`sbcSyncedIp`, `prodSyncedIp`) を保存 |
| Worker 監視周期 | Cron トリガー `* * * * *` (1 分間隔) で死活状態と復帰条件を評価 |
| 障害判定 (`FAILOVER_AFTER_SEC`) | `180` 秒 (3 分) ハートビート途絶で `FAILOVER` へ移行し，GCE VM を起動して本番 A レコードを切替 |
| 復帰判定 (`FAILBACK_STABLE_SEC`) | `FAILOVER` 中に `300` 秒 (5 分) 継続してハートビートを受信したら，GCE VM を停止 (STONITH) した後に本番 A レコードを SBC の IP へ復元して `NORMAL` へ復帰 |
| 自動実行スイッチ (`autoFailover`) | Durable Objects 内で `true` / `false` を管理 (既定 `true`，`false` の間は Cron 評価が閾値判定をスキップする)．`just gcp auto on\|off` または Discord の `/torii auto <enabled>` で `wrangler deploy` なしに即時切替できる．`autoResumeSec` (例: `just gcp deploy-image` 時の `3600` 秒) を指定すると期限経過後に自動で `true` へ復帰する |
| Worker DDNS | `POST /torii-chan/ping` 受信時に `CF-Connecting-IP` の IPv4 変化を検知すると `torii-chan-sbc.t3u.uk` を常時更新し，モードが `NORMAL` の場合のみ本番ドメイン (`torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`) も更新する．IP 未変化かつ同期済み時は Cloudflare DNS API を呼ばず，DNS API エラー時は `sbcSyncedIp` / `prodSyncedIp` の差分により次回 ping で自動再試行する |
| 外部監視 (UptimeFlare) | `GET https://099102.xyz/torii-chan/health` が状態に応じて HTTP `200` / `503` を返却 |
| Discord Bot (`torii-chan`) | `POST https://099102.xyz/torii-chan/discord` でスラッシュコマンド (`/torii sys [host]` による SBC・GCP メトリクス確認を含む) を受付する．コマンド定義の登録・更新は `POST /torii-chan/discord/sync` を実行する |

手動操作と Worker 状態は自動同期される．`just gcp up` / `down` (`--skip-dns` 未指定時) は DNS 更新後に Worker のモードを `FAILOVER` / `NORMAL` へ同期し，`just gcp deploy-image` は適用前に `autoFailover: false` (3600 秒の安全用自動復帰 TTL 付き) を設定して処理終了時に `true` へ戻す．

## 運用上の注意

物理 SBC と `torii-chan-gcp` は別個の SSH ホスト鍵を持つ．フェイルオーバーで同一の Nebula IP (`10.0.0.1`) や `torii-chan.099102.xyz` へ接続するとホスト鍵不一致警告が発生するため，切替時は必要に応じて `ssh-keygen -R <host>` で対象エントリを更新する．帯域外アクセス経路の詳細は [非常用 SSH アクセス](emergency-access.md) を参照する．

## 関連ドキュメント

- [ドキュメント目次](../README.md)
- [非常用 SSH アクセス (Cloudflare Tunnel)](emergency-access.md) — Tunnel トークン排他利用時の帯域外 SSH 接続
- [ネットワークアーキテクチャ](../architecture/network.md) — マルチサイト構成と DNS・フェイルオーバー設計
- [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) — Worker のエンドポイント，Durable Objects 状態仕様，シークレット一覧
- [terraform/README.md](../../terraform/README.md) — OpenTofu リソース定義と初期構築ワークフロー
