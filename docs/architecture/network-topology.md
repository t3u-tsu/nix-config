# ネットワークアーキテクチャ

拠点T (エッジゲートウェイ)，GCP 大阪リージョン (待機フェイルオーバー VM)，拠点A (サーバークラスタ)，およびクライアント端末を接続するネットワーク構成，DNS・フェイルオーバー機構，ポート開放，セキュリティ境界の設計仕様．

## 1. 全体構成と 3 つの通信系統

ネットワークは用途と障害分離の観点から 3 つの独立した通信系統で構成する．

| 通信系統 | 基盤・アドレス空間 | 対象ノード | 主な用途 |
| :--- | :--- | :--- | :--- |
| 通常通信プレーン | Nebula メッシュ (`10.0.0.0/24`, MTU 1320, UDP 4242) | 全ノード (サーバー 4 台，クライアント 2 台) | 拠点間・端末間 SSH，Restic バックアップ，Minecraft 内部転送 |
| 外部公開・ゲートウェイ系統 | `t3u.uk` + `099102.xyz/torii-chan/*` + GCP 大阪 (`asia-northeast2-a`) | `torii-chan`, `torii-chan-gcp`, `shosoin-tan` | 動的 IPv4 追跡 (Worker DDNS)，Minecraft TCP 25565 DNAT，障害時 SBC↔GCP フェイルオーバー |
| 非常用帯域外管理系統 | `*.099102.xyz` (Cloudflare Tunnel, Outbound HTTPS/QUIC 443) | サーバー 4 台 (`torii-chan`, `sando-kun`, `kagutsuchi-sama`, `shosoin-tan`) | Nebula 非依存のアウトバウンド常時接続 SSH による緊急復旧 |

```mermaid
flowchart TD
    subgraph WAN["外部インターネット (WAN)"]
        Player["Minecraft プレイヤー"]
        CF_DNS["Cloudflare DNS (t3u.uk)"]
        CF_Worker["Cloudflare Worker (099102.xyz/torii-chan/*)"]
        CF_ZT["Cloudflare Zero Trust (*.099102.xyz)"]
    end

    subgraph SiteT["拠点T (LAN: 192.168.0.0/24)"]
        Torii["torii-chan (10.0.0.1 / 192.168.0.128) — SBC Lighthouse / Relay / DNAT"]
    end

    subgraph GCP["GCP 大阪 (asia-northeast2-a)"]
        ToriiGCP["torii-chan-gcp (10.0.0.1 排他代替) — 待機 TERMINATED"]
    end

    subgraph SiteA["拠点A (LAN: 192.168.42.0/24)"]
        Shosoin["shosoin-tan (10.0.0.4) — Minecraft / Discord Bridge / ZFS"]
        Kagutsuchi["kagutsuchi-sama (10.0.0.3) — 計算 / Restic 保管庫"]
        Sando["sando-kun (10.0.0.2) — 汎用タワーサーバー"]
    end

    subgraph Clients["クライアント端末 (拠点A / モバイル)"]
        BrokenPC["BrokenPC (10.0.0.100)"]
        X1C7["x1c7 (10.0.0.101)"]
    end

    Player -->|"TCP 25565"| CF_DNS
    CF_DNS -->|"通常時 A レコード"| Torii
    CF_DNS -.->|"フェイルオーバー時 A レコード"| ToriiGCP

    Torii -->|"IPv4 POST /torii-chan/ping (30 秒間隔)"| CF_Worker
    CF_Worker -.->|"DNS 更新 (DDNS / 切替)"| CF_DNS
    CF_Worker -.->|"障害時起動 / 復旧時停止 (STONITH)"| ToriiGCP

    Torii -->|"DNAT :25565 (Nebula 経由)"| Shosoin
    ToriiGCP -.->|"DNAT :25565 (切替時)"| Shosoin

    Clients <-->|"Nebula メッシュ (10.0.0.0/24)"| SiteA
    Clients <-->|"Nebula SSH / Relay"| Torii
    Shosoin -->|"Restic SFTP (10.0.0.3)"| Kagutsuchi

    Torii -.->|"Outbound Tunnel"| CF_ZT
    Shosoin -.->|"Outbound Tunnel"| CF_ZT
    Kagutsuchi -.->|"Outbound Tunnel"| CF_ZT
    Sando -.->|"Outbound Tunnel"| CF_ZT
```

---

## 2. ドメインと DNS 設計

公開・本番トラフィックには `t3u.uk` を割り当て，Cloudflare の死活監視 Worker (apex ドメイン `099102.xyz`) および非常用 SSH 基盤 (`<hostname>.099102.xyz`) には `099102.xyz` を分離して割り当てる．

| FQDN | レコード | 用途 | 更新主体 | 通常時の向き先 | フェイルオーバー時の向き先 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `torii-chan.t3u.uk` | A (TTL 60s) | Nebula Lighthouse / ゲートウェイ入口 | Cloudflare Worker (`torii-chan-failover`) / `just gcp` | 物理 SBC WAN IPv4 | GCP VM 外部 IPv4 |
| `mc.t3u.uk`, `*.mc.t3u.uk` | A (TTL 60s) | Minecraft サーバー公開 | Cloudflare Worker (`torii-chan-failover`) / `just gcp` | 物理 SBC WAN IPv4 | GCP VM 外部 IPv4 |
| `torii-chan-sbc.t3u.uk` | A (TTL 60s) | 物理 SBC の現在 WAN IPv4 追跡 (切り戻し先の参照元) | Cloudflare Worker (`torii-chan-failover`) | 物理 SBC WAN IPv4 | 物理 SBC WAN IPv4 (維持) |
| `099102.xyz` | Custom Domain (Worker) | 死活監視ハートビート (`POST /torii-chan/ping`)，GCP 待機メトリクス送信 (`POST /torii-chan/metrics`)，管理 API (`GET /torii-chan/status`, `POST /torii-chan/mode`, `POST /torii-chan/trigger`, `POST /torii-chan/discord/sync`)，ヘルスチェック (`GET /torii-chan/health`)，`torii-chan` Discord Bot (`POST /torii-chan/discord`) | [workers/gcp-failover/wrangler.toml](../../workers/gcp-failover/wrangler.toml) | Cloudflare Worker | Cloudflare Worker |
| `<hostname>.099102.xyz` | CNAME → Tunnel | 非常用 Cloudflare Tunnel SSH (4 サーバー) | Cloudflare Tunnel (`cloudflared`) | 各サーバーの `cloudflared` | 各サーバーの `cloudflared` |

---

## 3. Nebula メッシュと IP アロケーション台帳

管理下の全ノードは `10.0.0.0/24` (インターフェース名 `nebula0`, MTU 1320) に配置する．ノード一覧とグループは [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix) で定義し，[nixos/networking/nebula.nix](../../nixos/networking/nebula.nix) および [scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh) が読み込む．`torii-chan` と `torii-chan-gcp` は `10.0.0.1` を排他共有し，同時に稼働させない．

| ホスト名 | Nebula IP | 物理拠点 / 内部 LAN | グループ | 役割・用途 |
| :--- | :--- | :--- | :--- | :--- |
| `torii-chan` | `10.0.0.1` | 拠点T (`192.168.0.128`) | `mgmt` | プライマリ Lighthouse & Relay，エッジゲートウェイ (Orange Pi Zero 3) |
| `torii-chan-gcp` | `10.0.0.1` (排他代替) | GCP 大阪 (`asia-northeast2-a`) | `mgmt` | オンデマンド待機フェイルオーバー VM (通常時は `TERMINATED`) |
| `sando-kun` | `10.0.0.2` | 拠点A (`192.168.42.x`) | `mgmt` | 汎用タワーサーバー (レガシー BIOS) |
| `kagutsuchi-sama` | `10.0.0.3` | 拠点A (`192.168.42.x`) | `mgmt` | 計算サーバー，Restic リモートバックアップ保管庫 |
| `shosoin-tan` | `10.0.0.4` | 拠点A (`192.168.42.x`) | `mgmt, app` | Minecraft サーバー，Discord Bridge，ZFS ストレージ |
| `BrokenPC` | `10.0.0.100` | 拠点A / モバイル | `mgmt, app` | サブ機 (可搬ノートPC)，ローカル LLM 推論 |
| `x1c7` | `10.0.0.101` | 拠点A / モバイル | `mgmt, app` | モバイルノートPC (ThinkPad X1C7) |

### 3.1 直接通信とリレー経路

同一 LAN 内にあるノード間は UDP ホールパンチング (`punchy.punch = true`, `punchy.respond = true`) により P2P で直接通信する．拠点間やモバイル回線など直接到達できない経路は，Lighthouse 兼 Relay である `torii-chan` (`torii-chan.t3u.uk:4242`) を経由して中継する．

### 3.2 同一 LAN 内での NAT Loopback 回避

拠点T の LAN 内から `torii-chan.t3u.uk` へ接続すると，ルータの NAT Loopback 非対応や IPv6 優先挙動により通信に失敗する場合がある．該当ホストでは [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) の `my.networking.local-network` を有効化し，`networking.hosts` で `torii-chan.t3u.uk` を `192.168.0.128` へ直接解決する．詳細な切り分け手順は [../troubleshooting/network-recovery.md](../troubleshooting/network-recovery.md#3-同一ルータ同居時の名前解決障害と-nat-loopback-回避) を参照する．

---

## 4. ゲートウェイ・DDNS・フェイルオーバー

物理 SBC (`torii-chan`) 上の `torii-chan-heartbeat.timer` ([nixos/services/gateway/heartbeat.nix](../../nixos/services/gateway/heartbeat.nix)) が 30 秒間隔で `curl -4` による IPv4 限定の `POST /torii-chan/ping` を `099102.xyz` へ送信する．送信ペイロードには軽量な SBC システムメトリクスを同梱する．GCP 待機 VM (`torii-chan-gcp`) は稼働時に `torii-chan-metrics.timer` から 30 秒間隔で `POST /torii-chan/metrics` へシステムメトリクスのみを送信する (死活判定や DDNS 更新には影響しない)．Cloudflare Worker (`torii-chan-failover`, [workers/gcp-failover/wrangler.toml](../../workers/gcp-failover/wrangler.toml)) は受信ヘッダ `CF-Connecting-IP` の IPv4 変化を検知すると，`torii-chan-sbc.t3u.uk` を常時更新し，`mode == "NORMAL"` の間は本番ドメイン (`torii-chan.t3u.uk, mc.t3u.uk, *.mc.t3u.uk`) も同時に更新する (`ddclient` は使用しない)．DNS 同期済みの IPv4 は Durable Objects (`FailoverState`, SQLite) に `sbcSyncedIp` および `prodSyncedIp` として記録し，Cloudflare DNS API の一時障害で更新に失敗した場合は次回 ping 受信時に自動で再試行する．

Worker の Cron (`* * * * *`) は Durable Objects (`FailoverState`, SQLite) の最終受信時刻と状態を評価し，`autoFailover = true` のとき自動切替を実行する (`autoFailover = false` の間はドライラン評価のみ)．自動切替の有効・無効は Discord の `/torii auto <enabled>` または CLI の `just gcp auto on|off` で動的に切り替える．外部監視向けに `GET /torii-chan/health` (正常時 `200`，障害・フェイルオーバー時 `503`) を公開し，`POST /torii-chan/discord` で `torii-chan` Discord Bot のインタラクションを受け付ける．

```mermaid
stateDiagram-v2
    [*] --> NORMAL
    NORMAL --> NORMAL: POST /torii-chan/ping (30 秒間隔) / IPv4 変化・未同期時に SBC・本番 DNS 更新
    NORMAL --> FAILOVER: 無応答 >= 180 秒 (3 分) / GCP VM 起動後に本番 DNS を GCP へ切替
    FAILOVER --> FAILOVER: 復旧待ち / SBC の ping 到達で torii-chan-sbc.t3u.uk のみ更新
    FAILOVER --> NORMAL: 安定到達 >= 300 秒 (5 分) / STONITH (GCP VM 停止確認後に本番 DNS を SBC へ復元)
```

各パラメータと手動操作の同期仕様は次のとおりである．

| 機構・パラメータ | 設定値 / 挙動 | 定義元 |
| :--- | :--- | :--- |
| ハートビート送信 | `torii-chan-heartbeat.timer` が 30 秒間隔で軽量な SBC システムメトリクスを同梱した `POST https://099102.xyz/torii-chan/ping` を送信 | [nixos/services/gateway/heartbeat.nix](../../nixos/services/gateway/heartbeat.nix) |
| GCP メトリクス送信 | `torii-chan-metrics.timer` が稼働中に 30 秒間隔で `POST https://099102.xyz/torii-chan/metrics` へ GCP 待機 VM のシステムメトリクスのみを送信 (死活判定には非関与) | [nixos/services/gateway/heartbeat.nix](../../nixos/services/gateway/heartbeat.nix) |
| 状態永続化・DDNS 再試行 | Durable Objects (`FailoverState`, SQLite) に状態と同期済み IP (`sbcSyncedIp`, `prodSyncedIp`) を保存し，一時的な DNS API エラー時は次回 ping で自動再試行 | [workers/gcp-failover/wrangler.toml](../../workers/gcp-failover/wrangler.toml) |
| 障害判定 (`FAILOVER_AFTER_SEC`) | 最終 ping から 180 秒 (3 分) 以上経過で `torii-chan-gcp` (`asia-northeast2-a`) を起動し，本番 A レコードを切替 | [workers/gcp-failover/wrangler.toml](../../workers/gcp-failover/wrangler.toml) |
| 復旧判定 (`FAILBACK_STABLE_SEC`) | `FAILOVER` 中に ping が到達し始めてから 300 秒 (5 分) 継続して安定到達したら，先に GCP VM を `TERMINATED` まで停止 (STONITH) し，その後本番 A レコードを SBC IPv4 へ復元 | [workers/gcp-failover/wrangler.toml](../../workers/gcp-failover/wrangler.toml) |
| 自動切替スイッチ (`autoFailover`) と手動同期 | `autoFailover` (`true` / `false`) は `/torii auto <enabled>` または `just gcp auto on\|off` で切り替える．`just gcp up` / `just gcp down` は DNS 更新後に Worker の `mode` を同期する．`just gcp deploy-image` は作業前に `autoFailover: false` (3600 秒の安全用自動復帰 TTL 付き) を設定し，完了時に `autoFailover: true` へ戻す | [workers/gcp-failover/src/index.js](../../workers/gcp-failover/src/index.js) |
| 外部監視・Discord Bot | `GET /torii-chan/health` (UptimeFlare 向け `200` / `503`) および `POST /torii-chan/discord` (`torii-chan` Discord Bot．`/torii sys [host]` で SBC・GCP のメトリクスを表示) を提供 | [workers/gcp-failover/src/index.js](../../workers/gcp-failover/src/index.js) |

手動切替・切り戻し・イメージ更新の実行手順は [../operations/gcp-failover.md](../operations/gcp-failover.md) を参照する．

### 4.1 ポートフォワーディング (Minecraft TCP 25565)

外部から `mc.t3u.uk:25565` へ届いた Minecraft トラフィックは，`torii-chan` (切替時は `torii-chan-gcp`) 上の `networking.nat` ([nixos/services/gateway/firewall.nix](../../nixos/services/gateway/firewall.nix)) により，Nebula トンネル経由で拠点A の `shosoin-tan` (`10.0.0.4:25565`) へ DNAT 転送する．戻り通信をゲートウェイ経由へ固定するため，`internalIPs = [ "10.0.0.4" ]` で MASQUERADE を適用している．

---

## 5. ポート開放とセキュリティ境界

外部公開ポートは Nebula と Minecraft の 2 ポートのみに限定し，管理用 SSH は Nebula 内部または Cloudflare Tunnel のみに制限する．

| ポート / プロトコル | 対象ホスト | 許可元 | 用途 | 定義ファイル |
| :--- | :--- | :--- | :--- | :--- |
| UDP 4242 | `torii-chan`, `torii-chan-gcp` | WAN (`0.0.0.0/0`．SBC は `[::]/0` も許可) | Nebula Lighthouse / Relay | [nixos/networking/nebula.nix](../../nixos/networking/nebula.nix)，[terraform/main.tf](../../terraform/main.tf) |
| TCP 25565 | `torii-chan`, `torii-chan-gcp` → `shosoin-tan` | WAN (`0.0.0.0/0`) | Minecraft 外部公開 (DNAT 転送) | [nixos/services/gateway/firewall.nix](../../nixos/services/gateway/firewall.nix)，[terraform/main.tf](../../terraform/main.tf) |
| TCP 22 | 全サーバー (`torii-chan`, `sando-kun`, `kagutsuchi-sama`, `shosoin-tan`) | `nebula0` (`mgmt` グループ) のみ (物理 LAN・WAN は遮断) | 管理用 SSH | [nixos/profiles/tower-server/security.nix](../../nixos/profiles/tower-server/security.nix)，[nixos/services/gateway/ssh.nix](../../nixos/services/gateway/ssh.nix) |
| Outbound HTTPS/QUIC 443 | 全サーバー 4 台 | 各サーバー → Cloudflare エッジ | 非常用帯域外 SSH (`cloudflared`) | [nixos/services/emergency-ssh/default.nix](../../nixos/services/emergency-ssh/default.nix) |

### 5.1 Nebula グループと証明書管理

Nebula ファイアウォールは `mgmt` (全ノードの基本管理グループ) と `app` (Minecraft, Discord Bridge，デスクトップ作業を許可するグループ) の 2 グループで通信を分離する．ルート CA および各ノード証明書は有効期間 10 年で発行し，秘密鍵は `agenix-rekey` で暗号化管理する．証明書の発行・失効 (`pki.blocklist`)・更新手順は [../operations/secret-management.md](../operations/secret-management.md) を参照する．

### 5.2 非常用帯域外 SSH の多層防御

各サーバーの `cloudflared` はアウトバウンド接続のみでトンネルを確立するため，外部からのポート走査を受けない．接続経路は次の 3 層で保護する．

1. エッジでの Cloudflare Zero Trust (Access) 認証 (メール OTP または SSO)
2. Cloudflare SSH CA による有効期限 3 分の短期証明書検証 (ブラウザ端末接続時)
3. OS 側の ED25519 ユーザー公開鍵認証 (PC CLI 接続時)

接続手順と障害時の使い分けは [../operations/emergency-cf-ssh.md](../operations/emergency-cf-ssh.md) を参照する．

---

## 関連ドキュメント

- [目次](../README.md) — 設計・運用ドキュメント一覧
- [リポジトリ全体アーキテクチャ](overview.md) — リポジトリの全体構成と設計方針
- [GCP フェイルオーバー運用マニュアル](../operations/gcp-failover.md) — 大阪リージョン待機 VM (`torii-chan-gcp`) の切替・切り戻し手順
- [非常用 SSH アクセス運用マニュアル](../operations/emergency-cf-ssh.md) — Cloudflare Tunnel 経由の帯域外アクセス手順
- [シークレット & 鍵ライフサイクル管理](../operations/secret-management.md) — agenix-rekey, age, Bitwarden による鍵・証明書管理方針
- [トラブルシューティング: ネットワーク](../troubleshooting/network-recovery.md) — ネットワーク障害時の切り分けと復旧手順
