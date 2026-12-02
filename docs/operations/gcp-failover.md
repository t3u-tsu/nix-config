# GCP フェイルオーバー運用マニュアル (torii-chan-gcp)

拠点T の物理 SBC (`torii-chan`) 障害時に，Google Cloud 大阪リージョン (`asia-northeast2-a`) のオンデマンド待機 VM (`torii-chan-gcp`) へ手動 (`just gcp`) またはオプションの Cloudflare Worker による自動フェイルオーバーで切り替え，復旧後に切り戻すための運用手順．

## 1. 概要と前提条件

通常時は `torii-chan-gcp` を `TERMINATED` 状態で待機させ，障害時のみ起動して Cloudflare DNS を切り替える．

| 項目 | 仕様・要件 |
| :--- | :--- |
| 対象ホスト | `torii-chan-gcp` (`asia-northeast2-a`, `e2-micro`, `x86_64-linux`) |
| 待機コスト | 約 $0.52/月 (`pd-standard` 10 GiB ブートディスクのみ．静的 IP・カスタムイメージは保持しない) |
| 稼働コスト | 約 $0.0157/時間 (`network_tier = "STANDARD"` により月 200 GiB まで無料エグレス．Google AI Pro の $10/月クレジット枠内) |
| 実行権限 | GCP プロジェクト編集権限 (`gcloud` / ADC)，Cloudflare DNS 編集権限 (`cf auth login` または `CLOUDFLARE_API_TOKEN`)，Bitwarden Master 鍵 (`just secret rekey` 時) |
| 必要ツール | `just`, `ysh`, `nix` (`nix develop` / `flake/dev.nix` により `gcloud`, `tofu`, `cf`, `dig`, `wrangler` を提供) |
| ローカル設定 | `terraform/backend.hcl` (GCS ステートバケット設定)，`terraform/terraform.tfvars` (`gcp_project_id` 定義．いずれも Git 追跡外) |

### 1.1 作業前チェックリスト

- [ ] `gcloud auth login` と `gcloud auth application-default login` が完了している．
- [ ] `terraform/backend.hcl` と `terraform/terraform.tfvars` (`gcp_project_id`) が配置済みである．
- [ ] DNS 切替を伴う操作では `cf auth login` が完了している (非対話実行時は環境変数 `CLOUDFLARE_API_TOKEN` を設定できる)．

---

## 2. 初期構築 (Day 0 / Day 1)

### Step 1: 基盤リソースの構築

`terraform/` 配下で GCS バックエンドを初期化し，`boot_image` 未設定のまま API・サービスアカウント・Secret Manager・ステージングバケット・ファイアウォールを作成する．

```bash
cd terraform
tofu init -backend-config=backend.hcl
tofu apply
```

### Step 2: 専用 SSH ホスト鍵の登録と再暗号化

物理 SBC と認証境界を分離するため，`torii-chan-gcp` 専用の ED25519 ホスト鍵を生成して GCP Secret Manager (`torii-chan-ssh-host-key`) に登録し，公開鍵を [hosts/torii-chan/gcp.nix](../../hosts/torii-chan/gcp.nix) の `age.rekey.hostPubkey` に反映して再暗号化する．

```bash
# 一時ディレクトリで専用鍵を生成して Secret Manager へ登録
tmp_dir=$(mktemp -d)
ssh-keygen -t ed25519 -N "" -C "root@torii-chan-gcp" -f "$tmp_dir/ssh_host_ed25519_key"
gcloud secrets versions add torii-chan-ssh-host-key --data-file="$tmp_dir/ssh_host_ed25519_key"
cat "$tmp_dir/ssh_host_ed25519_key.pub"
shred -u "$tmp_dir/ssh_host_ed25519_key" && rm -rf "$tmp_dir"

# hosts/torii-chan/gcp.nix の age.rekey.hostPubkey 更新後に再暗号化
just secret rekey
```

再暗号化ファイルは `secrets/rekeyed/hosts/torii-chan-gcp/` 配下に出力される．

### Step 3: NixOS GCE イメージのビルドとデプロイ

`just gcp deploy-image` を実行し，`torii-chan-gcp` イメージのビルド，GCS アップロード，一時 GCE イメージ作成，OpenTofu による待機 VM 作成，ステージング削除を一括で行う．

```bash
just gcp deploy-image
```

完了後，VM は `TERMINATED` 状態で待機し，一時イメージと GCS オブジェクトは即時削除される．

### Step 4: 初回起動と鍵取得・Nebula 起動の検証

DNS を変更せずに VM を起動し，`gcp-fetch-host-key.service` が Secret Manager からホスト鍵を取得して自動再起動し，`agenix.service` と `nebula@nebula0.service` が正常起動することをシリアルコンソールで確認する．

```bash
just gcp up --skip-dns
gcloud compute instances get-serial-port-output torii-chan-gcp --zone=asia-northeast2-a
just gcp down --skip-dns
```

---

## 3. 日常運用 (Day 2)

### Step 5: 状態確認

GCE インスタンスの状態・エフェメラル IP，および本番 DNS (`torii-chan.t3u.uk`, `mc.t3u.uk`, `torii-chan-sbc.t3u.uk`) の解決結果を一覧表示する．

```bash
just gcp status
```

### Step 6: 手動フェイルオーバー

拠点T の SBC が停止または到達不能になった場合，GCE VM を起動して本番 A レコード (`torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`，TTL 60 秒) を VM の外部 IPv4 へ切り替える．

```bash
just gcp up

# 非対話実行時は環境変数 CLOUDFLARE_API_TOKEN を指定
CLOUDFLARE_API_TOKEN="<token>" just gcp up
```

### Step 7: 切り戻し (STONITH)

拠点T の SBC が復旧したら，`just gcp down` で切り戻す．課金停止とスプリットブレイン防止のため，スクリプトは先に GCE VM を停止 (STONITH) してから，本番 DNS を `torii-chan-sbc.t3u.uk` の解決先 IP へ復元する．

```bash
just gcp down

# torii-chan-sbc.t3u.uk を解決できない場合は戻し先 IP を明示指定
just gcp down --ip <SBC_WAN_IP>
```

### Step 8: OS イメージ更新

`torii-chan-gcp` の設定更新や NixOS アップグレードはイミュータブルなイメージ差し替えで適用する．VM 再作成を伴う OpenTofu 適用は必ず `just gcp deploy-image` を経由する (`--keep-image` で一時イメージを保持)．新しいブートディスクは初回起動時に Secret Manager から SSH ホスト鍵を取得して自動再起動するため，デプロイ直後に DNS 切替なしで 1 回ウォームアップ起動し，シリアルコンソールを確認してから停止する．

```bash
just gcp deploy-image
just gcp up --skip-dns
gcloud compute instances get-serial-port-output torii-chan-gcp --zone=asia-northeast2-a
just gcp down --skip-dns
```

### Step 9: 自動フェイルオーバー Worker の状態確認と有効化・無効化

Cloudflare Worker (`torii-chan-failover`) の自動フェイルオーバーおよび DDNS 更新の主要パラメータは次のとおりである (構成図と状態遷移は [ネットワークアーキテクチャ](../architecture/network-topology.md) を参照)．

| 項目 | 設定値・挙動 |
| :--- | :--- |
| ハートビート送信 | 物理 SBC 上の `torii-chan-heartbeat.timer` が 30 秒間隔で軽量な SBC システムメトリクスを同梱した `POST https://099102.xyz/torii-chan/ping` を送信 (`my.services.gateway.heartbeat.interval = "30s"`) |
| GCP メトリクス送信 | `torii-chan-gcp` 上の `torii-chan-metrics.timer` が稼働中 30 秒間隔で `POST https://099102.xyz/torii-chan/metrics` へシステムメトリクスのみを送信 (`my.services.gateway.metrics.interval = "30s"`．死活判定・DDNS 更新には非関与) |
| 状態永続化 | Durable Objects (`FailoverState`, SQLite) にモード，`autoFailover` スイッチ，安全用自動復帰時刻，最終受信時刻，同期済み IP (`sbcSyncedIp`, `prodSyncedIp`) を保存 |
| Worker 監視周期 | Cron トリガー `* * * * *` (1 分間隔) で死活状態と復旧条件を評価 |
| 障害判定 (`FAILOVER_AFTER_SEC`) | `180` 秒 (3 分) ハートビート途絶で `FAILOVER` へ移行し，GCE VM を起動して本番 A レコードを切替 |
| 復旧判定 (`FAILBACK_STABLE_SEC`) | `FAILOVER` 中に `300` 秒 (5 分) 継続してハートビートを受信したら，GCE VM を停止 (STONITH) した後に本番 A レコードを SBC の IP へ復元して `NORMAL` へ復帰 |
| 自動実行スイッチ (`autoFailover`) | Durable Objects 内で `true` / `false` を管理する (既定 `true`，`false` の間は Cron 評価で閾値判定をスキップし `noop` (`auto_failover_disabled`) を返す)．`just gcp auto on\|off` または Discord の `/torii auto <enabled>` で `wrangler deploy` なしに即時切替できる．`autoResumeSec` (例: `just gcp deploy-image` 時の `3600` 秒) を指定すると期限経過後に自動で `true` へ復帰する |
| Worker DDNS | `POST /torii-chan/ping` 受信時に `CF-Connecting-IP` の IPv4 変化を検知すると，`torii-chan-sbc.t3u.uk` を常時更新し，`mode` が `NORMAL` の場合のみ本番ドメイン (`torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`) も更新 (IP 未変化かつ同期済み時は Cloudflare DNS API を呼ばず，一時的な DNS API エラー時は `sbcSyncedIp` / `prodSyncedIp` の差分により次回 ping で自動再試行) |
| 外部監視 (UptimeFlare) | `GET https://099102.xyz/torii-chan/health` が状態に応じて HTTP `200` / `503` を返却 |
| Discord Bot (`torii-chan`) | `POST https://099102.xyz/torii-chan/discord` でスラッシュコマンド (`/torii sys [host]` による SBC・GCP メトリクス確認を含む) を受付．コマンド定義の登録・更新は管理ルート `POST https://099102.xyz/torii-chan/discord/sync` を実行 |

`POST /torii-chan/ping` は `HEARTBEAT_TOKEN` による Bearer 認証 (`Authorization: Bearer <token>`) を検証する．`POST /torii-chan/metrics` は専用シークレット `METRICS_TOKEN` (`secrets/master/services/heartbeat/metrics_token.env.age` に格納し `wrangler secret put METRICS_TOKEN` で設定) を検証し，Worker 側で `METRICS_TOKEN` が未設定の間のみ `HEARTBEAT_TOKEN` へフォールバックする．管理ルート (`GET /torii-chan/status`, `POST /torii-chan/mode`, `POST /torii-chan/trigger`, `POST /torii-chan/discord/sync`) は `ADMIN_TOKEN` による Bearer 認証を厳密に検証する (`HEARTBEAT_TOKEN` へのフォールバックはない)．`GET /torii-chan/health` は UptimeFlare 等の外部監視エンドポイントとして動作し，`POST /torii-chan/discord` は Discord の署名検証を行う．

`just gcp auto` / `up` / `down` / `deploy-image` は環境変数 `ADMIN_TOKEN` または `secrets/master/services/heartbeat/admin_token.env.age` から管理トークンを読み込む．対話端末上で Bitwarden がロックされている場合はその場でロック解除プロンプトを表示するため，事前に `just secret unlock` を実行する必要はない (非対話環境では `ADMIN_TOKEN` または `BW_SESSION` を指定する)．Worker 側にも `wrangler secret put ADMIN_TOKEN` で同一のトークンを設定しておく．

```bash
just gcp auto status
just gcp auto off
just gcp auto on

# Discord Bot (torii-chan) のスラッシュコマンドを登録・更新 (グローバル登録時は guildId を省略)
curl -fsS -X POST https://099102.xyz/torii-chan/discord/sync \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"applicationId":"<APP_ID>","guildId":"<GUILD_ID>"}'
```

手動操作およびイメージ更新では Worker の状態が自動で同期される．

| コマンド | Worker への自動同期動作 |
| :--- | :--- |
| `just gcp up` / `just gcp down` (`--skip-dns` 未指定時) | DNS 更新後に Worker の `mode` を `FAILOVER` / `NORMAL` へ同期する．トークン未取得時は警告のみを標準エラーへ出力し，フェイルオーバー処理自体は継続する． |
| `just gcp deploy-image` | `tofu apply` 実行前に `autoFailover` が有効であれば `autoFailover: false` (3600 秒の安全用自動復帰 TTL 付き) を設定し，処理終了時のクリーンアップで `autoFailover: true` へ戻す． |

---

## 4. 事後検証

フェイルオーバー後または切り戻し後に `just gcp status` を実行し，GCE インスタンス状態と DNS 解決先が期待どおりであることを確認する．

```bash
just gcp status
```

期待出力 (通常待機時):

```text
GCE Instance : torii-chan-gcp (asia-northeast2-a)
GCE Status   : TERMINATED
GCE Nat IP   : (none)
DNS torii-chan.t3u.uk : <SBC_WAN_IP>
DNS mc.t3u.uk : <SBC_WAN_IP>
DNS torii-chan-sbc.t3u.uk : <SBC_WAN_IP>
```

稼働時は `GCE Status : RUNNING` と `GCE Nat IP` が表示され，`torii-chan.t3u.uk` と `mc.t3u.uk` が `GCE Nat IP` と一致する．

---

## 5. 運用上の注意事項

| 項目 | 内容と対処 |
| :--- | :--- |
| `known_hosts` の差異 | 物理 SBC (`torii-chan`) と `torii-chan-gcp` は別個の SSH ホスト鍵を持つため，同一 IP (`10.0.0.1`) や `torii-chan.099102.xyz` へ接続するとホスト鍵不一致警告が発生する．切替時は必要に応じて `ssh-keygen -R` で対象エントリを更新する． |
| SBC と GCP の同時稼働禁止 | 両ノードは Nebula IP (`10.0.0.1`) および Cloudflare Tunnel トークン (`emergency_ssh_token.age`) を共有する．同時起動すると Tunnel・Nebula の競合や，Worker のモード状態と実稼働ノードの不整合が発生するため，検証時 (`--skip-dns`) を除き両者を同時に稼働させない． |
| 拠点T LAN ホストの名前解決固定 | `my.networking.local-network.enable = true` を設定した拠点T の LAN 内ホストは `/etc/hosts` で `torii-chan.t3u.uk` を `192.168.0.128` に固定しているため，フェイルオーバー時の Cloudflare DNS 切替に追従しない． |
| STONITH 切り戻し時の DNS 復元遅延 | 切り戻しはスプリットブレイン防止を優先し，GCE VM を停止してから本番 DNS を復元する．停止直後に Cloudflare API へ到達できない場合，次回の Cron 再試行が成功するまで本番 DNS が停止済み GCE IP を指した状態が継続する． |
| シークレットローテーション時のイメージ再デプロイ | `torii-chan-gcp` はイミュータブルイメージで動作するため，GCP VM が使用する `HEARTBEAT_TOKEN`, `METRICS_TOKEN`, `torii-chan-ssh-host-key` を更新した場合は，必要に応じた `just secret rekey` の後に `just gcp deploy-image` とウォームアップ起動を実行して反映する． |

---

## 関連ドキュメント
- [目次](../README.md) — 設計・運用ドキュメント一覧
- [ネットワークアーキテクチャ](../architecture/network-topology.md) — マルチサイト構成と DNS・フェイルオーバー設計
- [シークレット & 鍵ライフサイクル管理](secret-management.md) — agenix-rekey とホスト鍵の管理方針
- [terraform/README.md](../../terraform/README.md) — OpenTofu リソース定義とバックエンド構成
- [workers/gcp-failover/README.md](../../workers/gcp-failover/README.md) — Cloudflare Worker のエンドポイントと Durable Objects 状態仕様
- [hosts/torii-chan/README.md](../../hosts/torii-chan/README.md) — `torii-chan` ホストバリアント一覧
