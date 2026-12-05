# ネットワーク構成

拠点T のエッジゲートウェイ (`torii-chan`)，GCP 大阪の待機 VM (`torii-chan-gcp`)，拠点A のサーバークラスタ，およびクライアント端末で構成するネットワークの，IP・ドメイン割り当て台帳とフェイルオーバー設計．

---

## 1. 全体構成

```mermaid
flowchart TD
    subgraph WAN["外部"]
        Player["Minecraft プレイヤー"]
        CF["Cloudflare DNS (t3u.uk)"]
        Worker["Cloudflare Worker (099102.xyz)"]
    end
    subgraph SiteT["拠点T (LAN 192.168.0.0/24)"]
        Torii["torii-chan (10.0.0.1 / 192.168.0.128) — SBC Lighthouse / Relay / DNAT"]
    end
    subgraph GCP["GCP 大阪 (asia-northeast2-a)"]
        GCPVM["torii-chan-gcp (10.0.0.1 排他) — 待機 VM"]
    end
    subgraph SiteA["拠点A (LAN 192.168.42.0/24)"]
        Shosoin["shosoin-tan (10.0.0.4) — Minecraft / ZFS"]
        Kagutsuchi["kagutsuchi-sama (10.0.0.3) — 計算 / Restic 保管庫"]
    end
    subgraph Clients["クライアント端末"]
        BrokenPC["BrokenPC (10.0.0.100)"]
        X1C7["x1c7 (10.0.0.101)"]
    end

    Player -->|"TCP 25565"| CF
    CF -->|"通常時 A レコード"| Torii
    CF -.->|"フェイルオーバー時"| GCPVM
    Torii -->|"POST /torii-chan/ping 30 秒間隔"| Worker
    Worker -.->|"DDNS / 起動・停止 (STONITH)"| GCPVM
    Torii -->|"DNAT :25565 (Nebula 経由)"| Shosoin
    GCPVM -.->|"DNAT :25565 (切替時)"| Shosoin
    Shosoin -->|"Restic SFTP"| Kagutsuchi
    BrokenPC <-->|"Nebula メッシュ (10.0.0.0/24)"| Shosoin
    X1C7 <-->|"Nebula メッシュ (10.0.0.0/24)"| Shosoin
    BrokenPC <-->|"Nebula SSH / Relay"| Torii
    X1C7 <-->|"Nebula SSH / Relay"| Torii
```

通信は次の 3 系統に分離する．

1. 通常通信プレーン: Nebula メッシュ (`10.0.0.0/24`, `nebula0`, MTU 1320, UDP 4242)．拠点間 SSH，Restic バックアップ，Minecraft 内部転送．同一 LAN 内は UDP ホールパンチング (`punchy.punch = true`, `punchy.respond = true`) で直接通信し，拠点間やモバイル回線は Lighthouse 兼 Relay の `torii-chan` が中継する．
2. 外部公開・ゲートウェイ系統: `t3u.uk` と `099102.xyz/torii-chan/*`．動的 IPv4 追跡，Minecraft 公開，SBC↔GCP フェイルオーバー．
3. 非常用帯域外管理系統: `<hostname>.099102.xyz` (Cloudflare Tunnel，アウトバウンド HTTPS/QUIC 443)．Nebula に依存しない緊急復旧 SSH．手順は [非常用 SSH アクセス](../operations/emergency-access.md) を参照する．

---

## 2. IP アロケーション台帳

ノードの Nebula IP とグループは [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix) の `nodes` が唯一の定義元であり，NixOS 設定 ([nixos/networking/nebula.nix](../../nixos/networking/nebula.nix)) と運用スクリプト ([scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh)) が同じ値を読む．新規ノードはこの台帳へ追記し，`octet` を割り当て IP の第 4 オクテットと一致させる．`torii-chan-gcp` は `networking.hostName = "torii-chan"` として構築されるため，`nodes` 上は `torii-chan` の定義を共有する．

| ホスト名 | Nebula IP | 拠点 / 内部 LAN | グループ | 役割 |
| :--- | :--- | :--- | :--- | :--- |
| `torii-chan` | `10.0.0.1` | 拠点T (`192.168.0.128`) | `mgmt` | プライマリ Lighthouse & Relay，エッジゲートウェイ (Orange Pi Zero 3) |
| `torii-chan-gcp` | `10.0.0.1` (排他代替) | GCP 大阪 (`asia-northeast2-a`) | `mgmt` | オンデマンド待機 VM (通常時 `TERMINATED`) |
| `sando-kun` | `10.0.0.2` | 拠点A (`192.168.42.x`) | `mgmt` | 汎用タワーサーバー (レガシー BIOS) |
| `kagutsuchi-sama` | `10.0.0.3` | 拠点A (`192.168.42.x`) | `mgmt` | 計算サーバー，Restic 保管庫 |
| `shosoin-tan` | `10.0.0.4` | 拠点A (`192.168.42.x`) | `mgmt, app` | Minecraft，Discord Bridge，ZFS ストレージ |
| `BrokenPC` | `10.0.0.100` | 拠点A / モバイル | `mgmt, app` | サブ機 (可搬ノートPC)，ローカル LLM 推論 |
| `x1c7` | `10.0.0.101` | 拠点A / モバイル | `mgmt, app` | モバイルノートPC (ThinkPad X1C7) |

`torii-chan` と `torii-chan-gcp` は `10.0.0.1` を排他共有する．ダウンストリームの設定 (Minecraft DNAT 転送先，バックアップ経路，クライアントの SSH 接続先) はすべて `10.0.0.1` を固定で参照するため，どちらが稼働していても同じアドレスを向けばよい．裏を返せば，両者の同時稼働は Nebula アドレスの二重化と DNAT 転送先の分裂を招くため，フェイルオーバー機構が排他を保証する (第 4 節)．

---

## 3. ドメイン割り当て台帳

| FQDN | 用途 | 更新主体 |
| :--- | :--- | :--- |
| `torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk` | ゲートウェイ入口・Minecraft 公開 (TTL 60s の A レコード) | Worker / `just gcp` |
| `torii-chan-sbc.t3u.uk` | 物理 SBC の現在 WAN IPv4 追跡 (切り戻しの参照元) | Worker |
| `099102.xyz` | 死活監視ハートビートと管理 API (Worker Custom Domain) | 静的 ([workers/gcp-failover/wrangler.toml](../../workers/gcp-failover/wrangler.toml)) |
| `<hostname>.099102.xyz` | 非常用 Cloudflare Tunnel SSH (サーバー 4 台) | 各サーバーの `cloudflared` |

本公開トラフィック (`t3u.uk`) と管理プレーン (`099102.xyz`) を別ドメインへ分離する．監視 Worker のエンドポイントと非常用 SSH の名前空間を本番ドメインから独立させることで，Worker まわりの設定変更・障害が本公開系の名前解決へ波及しない．`torii-chan-sbc.t3u.uk` はフェイルオーバー中も SBC の WAN IPv4 を追跡し続け，切り戻し時の DNS 復元値の参照元となる．

---

## 4. フェイルオーバーと STONITH

物理 SBC の `torii-chan-heartbeat.timer` ([nixos/services/gateway/heartbeat.nix](../../nixos/services/gateway/heartbeat.nix)) は死活監視兼メトリクス送信として `POST /torii-chan/ping` を送信し，GCP 待機 VM は稼働中に `torii-chan-metrics.timer` から `POST /torii-chan/metrics` へシステムメトリクスのみを送信する．メトリクス送信と死活判定を別エンドポイントに分けることで，VM 側の送信失敗がフェイルオーバー状態を誤動作させない．

Cloudflare Worker (`torii-chan-failover`) は受信ヘッダ `CF-Connecting-IP` の IPv4 変化を検知して DNS を更新する (`ddclient` は使わない)．無応答が続くと `torii-chan-gcp` を起動して本番 A レコードを切り替え，SBC の復旧が安定すると先に GCP VM を `TERMINATED` まで停止 (STONITH) し，停止を確認してから本番 A レコードを SBC の IPv4 へ復元する．

切り戻しの順序「VM 停止確認 → DNS 復元」は排他契約 (第 2 節) を守るための必須条件である．TTL 60 秒の A レコードを先に戻すと，両者が同時に `10.0.0.1` を持ち，`10.0.0.1` を参照する全設定の転送先が分裂する．STONITH を先に行うことで，切り戻し途中の一貫性を保証する．

自動切替の閾値・状態管理パラメータ・手動切替・切り戻し手順は [GCP フェイルオーバー運用手順](../operations/gcp-failover.md) を参照する．

外部から `mc.t3u.uk:25565` へ届いた Minecraft トラフィックは，稼働中のゲートウェイ上の `networking.nat` ([nixos/services/gateway/firewall.nix](../../nixos/services/gateway/firewall.nix)) により Nebula トンネル経由で `shosoin-tan` (`10.0.0.4:25565`) へ DNAT 転送する．戻り通信をゲートウェイ経由へ固定するため `internalIPs = [ "10.0.0.4" ]` で MASQUERADE を適用する．

---

## 5. LAN 内の名前解決 (NAT Loopback 回避)

拠点T の LAN 内から `torii-chan.t3u.uk` へ接続すると，ルータの NAT Loopback 非対応や IPv6 優先挙動により通信が失敗する場合がある．該当ホストでは [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) の `my.networking.local-network` を有効化し，`networking.hosts` で `torii-chan.t3u.uk` を `192.168.0.128` へ直接解決する．対象は拠点T 内の数台であるため，ローカル DNS サーバを立てず hosts で解決し，追加コンポーネントと外部 DNS への影響を排除する．切り分け手順は [トラブルシューティング](../troubleshooting.md) を参照する．

---

## 6. ポート開放と Nebula グループ

外部公開ポートは Nebula と Minecraft の 2 ポートのみに限定する．管理用 SSH は物理 LAN・WAN を遮断し，Nebula 内部 (`mgmt` グループ) または Cloudflare Tunnel のみに限定する．

| ポート / プロトコル | 対象 | 用途 | 定義元 |
| :--- | :--- | :--- | :--- |
| UDP 4242 | `torii-chan`, `torii-chan-gcp` | Nebula Lighthouse / Relay | [nixos/networking/nebula.nix](../../nixos/networking/nebula.nix), [terraform/main.tf](../../terraform/main.tf) |
| TCP 25565 | ゲートウェイ → `shosoin-tan` | Minecraft 外部公開 (DNAT) | [nixos/services/gateway/firewall.nix](../../nixos/services/gateway/firewall.nix), [terraform/main.tf](../../terraform/main.tf) |
| TCP 22 | 全サーバー | 管理用 SSH (`nebula0` のみ) | [nixos/profiles/tower-server/security.nix](../../nixos/profiles/tower-server/security.nix), [nixos/services/gateway/ssh.nix](../../nixos/services/gateway/ssh.nix) |
| Outbound HTTPS/QUIC 443 | 全サーバー → Cloudflare エッジ | 非常用帯域外 SSH (`cloudflared`) | [nixos/services/emergency-ssh/default.nix](../../nixos/services/emergency-ssh/default.nix) |

Nebula ファイアウォールは `mgmt` (全ノードの基本管理) と `app` (Minecraft, Discord Bridge，デスクトップ作業) の 2 グループで通信を分離する．証明書の発行・失効・更新手順は [シークレット & 鍵運用](../operations/secrets.md) を参照する．

---

## 関連ドキュメント

- [目次](../README.md) — 設計・運用ドキュメント一覧
- [設計メモ](design-notes.md) — モジュール合成と variants の設計判断
- [GCP フェイルオーバー運用手順](../operations/gcp-failover.md) — 切替・切り戻し・イメージ更新の実行手順
- [非常用 SSH アクセス](../operations/emergency-access.md) — Cloudflare Tunnel 経由の帯域外アクセス手順
- [シークレット & 鍵運用](../operations/secrets.md) — Nebula 証明書の発行と失効
- [トラブルシューティング](../troubleshooting.md) — ネットワーク障害時の切り分けと復旧
