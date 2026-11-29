# ネットワークアーキテクチャ

拠点間 (拠点T・拠点A・クラウド) の物理・論理トポロジ，Nebula メッシュ VPN，WAN/LAN 接続経路，ポートフォワーディング，およびセキュリティ境界の設計仕様．

## 1. マルチサイト・ネットワーク全体トポロジ

拠点T (エッジゲートウェイ・Lighthouse) と拠点A (サーバークラスタ・端末群) を Nebula メッシュ VPN (`10.0.0.0/24`, MTU 1320) で相互接続する．クライアント端末 (BrokenPC, x1c7) は拠点A LAN 内および公衆網 (モバイル) から Nebula を経由してクラスタへ参加する．

```mermaid
flowchart TD
    subgraph WAN["外部インターネット (WAN)"]
        User["Minecraft プレイヤー / 外部接続"]
        CF["Cloudflare DNS (DDNS)"]
        CF_ZT["Cloudflare Zero Trust<br>(Access / SSH CA)"]
        AdminExt["管理者 (外出先 / 障害対応)"]
    end

    subgraph SiteT["【拠点T】 (LAN: 192.168.0.0/24)"]
        TRouter["拠点Tルータ (192.168.0.1)"]
        Torii["torii-chan (10.0.0.1 / 192.168.0.128)<br>Orange Pi Zero 3 SBC<br>・プライマリ Lighthouse & Relay<br>・死活監視ハートビート送信 (Worker DDNS)<br>・ポートフォワード (:25565)<br>・非常用 SSH (torii-chan.099102.xyz)"]
        TRouter --- Torii
    end

    subgraph SiteA["【拠点A】 (LAN: 192.168.42.0/24)"]
        ARouter["拠点Aルータ (192.168.42.1)"]

        subgraph Servers["サーバー群 (Nebula: 10.0.0.0/24)"]
            Shosoin["shosoin-tan (10.0.0.4)<br>・Minecraft サーバー (:25565)<br>・Discord Bridge DB<br>・ZFS Mirror<br>・非常用 SSH (shosoin-tan.099102.xyz)"]
            Kagutsuchi["kagutsuchi-sama (10.0.0.3)<br>・Restic バックアップ保管庫<br>・計算サーバー<br>・非常用 SSH (kagutsuchi-sama.099102.xyz)"]
            Sando["sando-kun (10.0.0.2)<br>・汎用タワーサーバー<br>・非常用 SSH (sando-kun.099102.xyz)"]
        end

        ARouter --- Servers
    end

    subgraph RoamingClients["【クライアント端末】 (拠点A / モバイル)"]
        BrokenPC["BrokenPC (10.0.0.100)<br>サブ機 (可搬ノートPC) / ローカル LLM"]
        X1C7["x1c7 (10.0.0.101)<br>モバイルノートPC (ThinkPad X1C7)"]
    end

    %% WAN トラフィック
    User -->|WAN 接続| CF
    CF -->|DDNS Aレコード| Torii
    Torii -->|"DNAT :25565 (Nebula経由)"| Shosoin

    %% 非常用帯域外アクセス (Cloudflare Tunnel)
    AdminExt -->|"Access 認証 / 短期証明書"| CF_ZT
    Torii -.->|"アウトバウンド Tunnel"| CF_ZT
    Servers -.->|"アウトバウンド Tunnel"| CF_ZT

    %% Nebula メッシュオーバーレイ通信
    RoamingClients <-->|"Nebula メッシュ (10.0.0.0/24)"| Servers
    RoamingClients <-->|"管理・SSH (Nebula)"| Torii
    Shosoin -->|"Restic SFTP (10.0.0.3)"| Kagutsuchi
```

---

## 2. Nebula IP アロケーション台帳

全ノードは `10.0.0.0/24` のプライベートアドレス空間に配置する (定義元: [lib/nebula-fleet.nix](../../lib/nebula-fleet.nix)．[scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh) が `FLEET` として読み込む)．

| ホスト名 | Nebula IP | 物理拠点 / 内部 LAN | ロール / グループ | 役割・用途 |
| :--- | :--- | :--- | :--- | :--- |
| `torii-chan` | `10.0.0.1` | 拠点T (`192.168.0.128`) | `mgmt` | プライマリ Lighthouse & Relay，エッジゲートウェイ |
| `torii-chan-gcp` | `10.0.0.1` (代替) | GCP 大阪 (`asia-northeast2-a`) | `mgmt` | オンデマンド待機フェイルオーバー VM (通常時は停止，拠点T 障害時に代替起動) |
| `sando-kun` | `10.0.0.2` | 拠点A (`192.168.42.x`) | `mgmt` | 汎用タワーサーバー (レガシー BIOS) |
| `kagutsuchi-sama` | `10.0.0.3` | 拠点A (`192.168.42.x`) | `mgmt` | 計算サーバー，Restic リモートバックアップ保管庫 |
| `shosoin-tan` | `10.0.0.4` | 拠点A (`192.168.42.x`) | `mgmt,app` | Minecraft サーバー，Discord Bridge，ZFS ストレージ |
| `BrokenPC` | `10.0.0.100` | 拠点A / モバイル | `mgmt,app` | サブ機 (可搬ノートPC)，ローカル LLM 推論 |
| `x1c7` | `10.0.0.101` | 拠点A / モバイル | `mgmt,app` | モバイルノートPC (ThinkPad X1C7) |

---

## 3. 主要なネットワーク機構

### 3.1 メッシュネットワークの適用範囲と通信構造
- 管理下の全ノード (`10.0.0.0/24`) 間でメッシュを構成し，外部インターネットや未登録端末とは論理的に分離する．
- 同一 LAN (拠点A 内など) にあるノード間は直接通信し，拠点間など直接到達できない場合は Lighthouse / Relay (`torii-chan`) を経由して接続する．

### 3.2 外部公開とポートフォワーディング
- 拠点Tの `torii-chan` が Cloudflare Worker (`torii-chan-failover`) へ定期ハートビートを送信し，Worker が送信元の動的グローバル IPv4 アドレスを検知して SBC 追跡用 A レコード (`torii-chan-sbc.t3u.uk`) および通常時の本番 A レコード (`torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`) を自動更新する．
- 拠点T 障害時は，Google Cloud 大阪リージョン (`asia-northeast2-a`) のオンデマンド待機 VM (`torii-chan-gcp`) を `just gcp up` で起動し，本番 A レコードを VM の外部 IPv4 へ切り替える．切り戻し時は `just gcp down` が VM を停止したうえで `torii-chan-sbc.t3u.uk` の解決先へ DNS を復元する (手順は [../operations/gcp-failover.md](../operations/gcp-failover.md) 参照)．
- 外部から届いた Minecraft トラフィック (TCP 25565) は，`torii-chan` の NixOS 標準ファイアウォール (iptables バックエンド，`networking.nat`) により Nebula トンネルを経由して拠点Aの `shosoin-tan` (`10.0.0.4:25565`) へ DNAT 転送する．

### 3.3 同一 LAN 内での直接接続と名前解決
- 拠点Tの LAN 内から外部公開ドメイン (`torii-chan.t3u.uk`) へアクセスする際，ルータのヘアピン NAT (NAT Loopback) 対応状況や IPv6 優先挙動によって通信障害が発生する場合がある．
- 回避策として，[nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) の `my.networking.local-network` を有効化し，`networking.hosts` で `torii-chan.t3u.uk` を `192.168.0.128` へ直接解決する (詳細は [../troubleshooting/network-recovery.md](../troubleshooting/network-recovery.md#3-同一ルータ同居時の名前解決障害と-nat-loopback-回避) 参照)．

### 3.4 非常用帯域外アクセス (Cloudflare Tunnel)
- Nebula メッシュ VPN や物理 LAN の疎通状態に依存しない独立した帯域外管理系統として，各サーバー (`torii-chan`, `sando-kun`, `kagutsuchi-sama`, `shosoin-tan`) 上で `cloudflared` が常時稼働する．
- 各ノードから Cloudflare エッジへのアウトバウンド常時接続 (HTTPS / QUIC) のみでトンネルを確立し，NAT やローカルファイアウォールを越えて外部から直接到達できる．
- Nebula 不通時や Lighthouse ダウン時でも，管理者は `<hostname>.099102.xyz` を通じて PC CLI (ProxyCommand) または Web ブラウザ (xterm.js ターミナル) 経由で各サーバーへアクセスし，緊急復旧作業を実施できる (詳細は [../operations/emergency-cf-ssh.md](../operations/emergency-cf-ssh.md) 参照)．

---

## 4. セキュリティ境界

### 4.1 SSH の Nebula 限定リッスン
拠点Aのサーバー群 (`shosoin-tan`, `kagutsuchi-sama`, `sando-kun`) の SSH ポート 22 は，物理 LAN や外部 WAN からは遮断し，`nebula0` インターフェース (`10.0.0.0/24`) 経由の接続のみ許可する．

### 4.2 グループによるゾーン分離
- `mgmt`: 全ノードに付与する基本管理グループ．
- `app`: アプリケーション通信 (Minecraft, Discord Bridge，デスクトップ作業) を許可するグループ．

### 4.3 証明書の有効期限管理
Nebula ルート CA およびノード証明書は有効期間 10 年で発行する (更新手順は [../operations/secret-management.md](../operations/secret-management.md) 参照)．

### 4.4 帯域外アクセスの多層防御
Cloudflare Tunnel はアウトバウンド接続のみで確立するため，外部からの直接走査や総当たり試行の対象にならず，接続は次の 3 層で保護する:
- エッジでの Cloudflare Zero Trust (Access) 認証 (メール OTP または SSO)
- Cloudflare SSH CA による有効期限 3 分の短期証明書検証 (Web ターミナル接続時)
- OS 側の ED25519 ユーザー公開鍵認証 (PC CLI 接続時)

---

## 関連ドキュメント
- [目次 (設計・運用ドキュメント)](../README.md) — 設計・運用ドキュメント一覧
- [非常用 SSH アクセス運用マニュアル (Cloudflare Tunnel)](../operations/emergency-cf-ssh.md) — Cloudflare Tunnel 経由の非常用アクセス手順
- [GCP フェイルオーバー運用マニュアル](../operations/gcp-failover.md) — 大阪リージョン待機 VM (`torii-chan-gcp`) の切替・切り戻し手順
- [リポジトリ全体アーキテクチャ](overview.md) — リポジトリの全体構成と設計方針
- [シークレット & 鍵ライフサイクル管理](../operations/secret-management.md) — agenix-rekey, age, Bitwarden による鍵・暗号化管理方針
- [トラブルシューティング: ネットワーク](../troubleshooting/network-recovery.md) — ネットワーク障害時の切り分けと復旧手順
