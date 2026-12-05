# GCP フェイルオーバー運用 (torii-chan-gcp)

拠点T の物理 SBC (`torii-chan`) が停止・到達不能になった場合，Google Cloud 大阪リージョン (`asia-northeast2-a`) の待機 VM (`torii-chan-gcp`) へ手動 (`just gcp`) または Cloudflare Worker の自動処理で切り替える．通常時は VM を `TERMINATED` で待機させ，課金をブートディスク分のみに抑える．

必要な権限と認証:

- GCP プロジェクト編集権限: `gcloud auth application-default login`
- Cloudflare DNS 編集権限: `cf auth login` (非対話実行時は環境変数 `CLOUDFLARE_API_TOKEN`)

OpenTofu のリソース定義と Day 0/Day 1 の初期構築は [terraform/README.md](../../terraform/README.md)，Worker のエンドポイント・認証・状態仕様は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

## 状態確認

```bash
just gcp status
```

- GCE インスタンスの状態・エフェメラル IP と，本番 DNS (`torii-chan.t3u.uk`, `mc.t3u.uk`, `torii-chan-sbc.t3u.uk`) の解決結果を一覧表示する．
- フェイルオーバー後と切り戻し後の双方で実行し，インスタンス状態と解決先 IP の整合を確認する．

## 手動フェイルオーバー

```bash
# GCE VM を起動し，本番 A レコード (torii-chan.t3u.uk, mc.t3u.uk, *.mc.t3u.uk) を VM の外部 IPv4 へ切替
just gcp up

# 非対話実行時は環境変数で Cloudflare の認証を渡す
CLOUDFLARE_API_TOKEN="<token>" just gcp up
```

- 物理 SBC と GCP VM は Nebula IP (`10.0.0.1`) と Cloudflare Tunnel トークンを排他共有する．
- 検証時 (`--skip-dns`) を除き，両者を同時に稼働させないこと．
- `--skip-dns` 未指定時は，DNS 更新後に Worker のモードを `FAILOVER` へ自動同期する．

## 切り戻し (STONITH)

拠点T の SBC が復旧したら切り戻す．課金停止とスプリットブレイン防止のため，先に GCE VM を停止 (STONITH) してから本番 DNS を `torii-chan-sbc.t3u.uk` の解決先 IP へ復元する．

```bash
just gcp down

# torii-chan-sbc.t3u.uk を解決できない場合は戻し先 IP を明示指定
just gcp down --ip <SBC_WAN_IP>
```

- `--skip-dns` 未指定時は，DNS 復元後に Worker のモードを `NORMAL` へ自動同期する．
- 切り戻し直後に Cloudflare API へ到達できない場合，次回の Worker Cron 再試行まで本番 DNS が停止済み GCE の IP を指した状態が続く．
- 拠点T LAN 内で [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) を有効化したホストは，`/etc/hosts` で `torii-chan.t3u.uk` を `192.168.0.128` に固定するため DNS 切替に追従しない．

## OS イメージ更新

`torii-chan-gcp` の設定変更や NixOS アップグレードはイミュータブルなイメージ差し替えで適用する．新しいブートディスクは初回起動時に Secret Manager から SSH ホスト鍵を取得して自動再起動するため，DNS 切替なしで 1 回ウォームアップ起動する．

```bash
just gcp deploy-image
just gcp up --skip-dns
gcloud compute instances get-serial-port-output torii-chan-gcp --zone=asia-northeast2-a
just gcp down --skip-dns
```

- VM 再作成を伴う OpenTofu 適用は手動の `boot_image` 編集を行わず，必ず `just gcp deploy-image` を経由する．
- `just gcp deploy-image` は適用前に `autoFailover: false` (3600 秒の安全用自動復帰 TTL 付き) を設定し，処理終了時に `true` へ戻す．
- `HEARTBEAT_TOKEN`, `METRICS_TOKEN`, `torii-chan-ssh-host-key` をローテーションした場合も，必要に応じた `just secret rekey` の後に同じ手順で再デプロイ・ウォームアップする．

## 自動フェイルオーバーの制御

```bash
# 現在のモードと autoFailover スイッチの確認
just gcp auto status

# 一時停止・再開 (wrangler deploy 不要で即時反映)
just gcp auto off
just gcp auto on
```

- `just gcp auto` / `up` / `down` / `deploy-image` は環境変数 `ADMIN_TOKEN` または [secrets/master/services/heartbeat/admin_token.env.age](../../secrets/master/services/heartbeat/admin_token.env.age) から管理トークンを読み込む．
- 対話端末では Bitwarden のロック解除プロンプトを表示するため，事前の `just secret unlock` は不要 (非対話環境では `ADMIN_TOKEN` または `BW_SESSION` を指定する)．
- Worker 側にも `wrangler secret put ADMIN_TOKEN` で同一トークンを設定しておく．

```bash
# Discord Bot (/torii) のスラッシュコマンドを登録・更新 (グローバル登録時は guildId を省略)
curl -fsS -X POST https://099102.xyz/torii-chan/discord/sync \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"applicationId":"<APP_ID>","guildId":"<GUILD_ID>"}'
```

## Worker パラメータ

自動フェイルオーバーと DDNS 更新の閾値・挙動は次の表を基準とする．エンドポイントのベース URL は `https://099102.xyz/torii-chan` で，詳細仕様とシークレット一覧は [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) を参照する．

| 項目 | 設定値・対象 | 挙動 |
| :--- | :--- | :--- |
| ハートビート送信 | `30s` (`POST /ping`) | SBC の `torii-chan-heartbeat.timer` がシステムメトリクス同梱で送信 (`my.services.gateway.heartbeat.interval`) |
| GCP メトリクス送信 | `30s` (`POST /metrics`) | `torii-chan-gcp` の `torii-chan-metrics.timer` が稼働中のみ送信 (`my.services.gateway.metrics.interval`．死活判定・DDNS 非関与) |
| 状態永続化 | Durable Objects (`FailoverState`, SQLite) | モード，`autoFailover`，安全用自動復帰時刻，最終受信時刻，同期済み IP (`sbcSyncedIp`, `prodSyncedIp`) を保存 |
| Worker 監視周期 | Cron `* * * * *` (1 分) | 死活状態と復帰条件を評価 |
| 障害判定 | `FAILOVER_AFTER_SEC = 180` (3 分) | ハートビート途絶で `FAILOVER` へ移行し，GCE VM を起動して本番 A レコードを切替 |
| 復帰判定 | `FAILBACK_STABLE_SEC = 300` (5 分) | `FAILOVER` 中の継続受信で GCE VM を停止 (STONITH) し，本番 A レコードを SBC IP へ復元して `NORMAL` へ復帰 |
| 自動実行スイッチ | `autoFailover` (既定 `true`) | `false` 中は Cron の閾値判定を停止し，`just gcp auto on\|off` や `/torii auto <enabled>` で即時切替 (`autoResumeSec` 指定時は期限後に自動復帰) |
| Worker DDNS (SBC) | `torii-chan-sbc.t3u.uk` | `POST /ping` の `CF-Connecting-IP` 変化時に常時更新 |
| Worker DDNS (本番) | `torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk` | `NORMAL` かつ IP 変化時のみ更新 (未変化時は API 呼出なし，失敗時は同期済み IP 差分で次回 ping 時に再試行) |
| 外部監視 (UptimeFlare) | `GET /health` | 状態に応じて HTTP `200` / `503` を返却 |
| Discord Bot (`torii-chan`) | `POST /discord` | `/torii sys [host]` 等のスラッシュコマンドを受付 (定義の登録・更新は `POST /discord/sync`) |

## 運用上の注意

- 物理 SBC と `torii-chan-gcp` は別個の SSH ホスト鍵を持つため，切替後に Nebula IP (`10.0.0.1`) や `torii-chan.099102.xyz` へ接続するとホスト鍵不一致警告が発生する．
- 切替時は必要に応じて `ssh-keygen -R <host>` で対象エントリを更新する．帯域外アクセス経路の詳細は [非常用 SSH アクセス](emergency-access.md) を参照する．

## 関連ドキュメント

- [ドキュメント目次](../README.md)
- [非常用 SSH アクセス (Cloudflare Tunnel)](emergency-access.md): Tunnel トークン排他利用時の帯域外 SSH 接続
- [ネットワークアーキテクチャ](../architecture/network.md): マルチサイト構成と DNS・フェイルオーバー設計
- [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md): Worker のエンドポイント，Durable Objects 状態仕様，シークレット一覧
- [terraform/README.md](../../terraform/README.md): OpenTofu リソース定義と初期構築ワークフロー
