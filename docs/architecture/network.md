# ネットワーク構成

物理 LAN，Nebula オーバーレイメッシュ，エッジ・外部公開・DNS，帯域外管理の 4 層に分離したネットワークの，IP・ドメイン割り当て台帳とフェイルオーバー設計．

```mermaid
flowchart TD
    subgraph WAN["外部"]
        Player["Minecraft プレイヤー"]
        CF["Cloudflare DNS (t3u.uk)"]
        Worker["Cloudflare Worker (099102.xyz)"]
    end
    subgraph SiteT["拠点T LAN (192.168.0.0/24)"]
        Torii["torii-chan: SBC / Lighthouse / Relay / CoreDNS / DNAT (10.0.0.1)"]
    end
    subgraph GCP["GCP 大阪 (asia-northeast2-a)"]
        GCPVM["torii-chan-gcp: 待機 VM / 10.0.0.1 (稼働時のみ引き継ぐ)"]
    end
    subgraph SiteA["拠点A LAN (192.168.42.0/24)"]
        Shosoin["shosoin-tan: Minecraft / ZFS (10.0.0.4)"]
        Kagutsuchi["kagutsuchi-sama: 計算 / Restic 保管庫 (10.0.0.3)"]
    end

    Player -->|"TCP 25565"| CF
    CF -->|"通常時 A レコード"| Torii
    CF -.->|"フェイルオーバー時"| GCPVM
    Torii -->|"WSS /torii-chan/ws?role=sbc (30 秒 ping/pong)"| Worker
    Worker -.->|"VM 起動・停止"| GCPVM
    Torii -->|"DNAT :25565 (Nebula 経由)"| Shosoin
    GCPVM -.->|"DNAT :25565 (切替時)"| Shosoin
```

| 層 | 役割 | アドレス空間 | 境界 |
| :--- | :--- | :--- | :--- |
| 物理・LAN | 拠点T / 拠点A の LAN と LAN 内名前解決 | `192.168.0.0/24`, `192.168.42.0/24` | 拠点間に直接経路なし，横断通信は Nebula へ集約 |
| Nebula (オーバーレイメッシュ) | 拠点横断の通常通信プレーン (SSH，バックアップ，内部転送) と `.internal` 名前解決 | `10.0.0.0/24` (`nebula0`, MTU 1320) | UDP 4242 のみで出入り，管理 SSH は `mgmt` に限定 |
| エッジ・外部公開・DNS | 外部公開，動的 DNS 追跡，SBC↔GCP フェイルオーバー | `t3u.uk`, `099102.xyz` | 受信は UDP 4242 と TCP 25565 のみ |
| 帯域外管理 | Nebula に依存しない緊急復旧 SSH (Cloudflare Tunnel) | `<hostname>.099102.xyz` | アウトバウンド HTTPS/QUIC 443 のみ，受信ポートなし |

## 物理ネットワーク・LAN 層

拠点T (`192.168.0.0/24`) と拠点A (`192.168.42.0/24`) は別回線の独立セグメントであり，LAN 間に直接経路を持たない．拠点横断の通信はすべて Nebula 層へ集約する．

拠点T の LAN ではエッジゲートウェイ `torii-chan` (`192.168.0.128`) のみが外部公開と中継を担い，拠点A の LAN に置くサーバークラスタは受信ポートを一切開かない．

拠点T の LAN 内から `torii-chan.t3u.uk` へ接続すると，ルータの NAT Loopback 非対応や IPv6 優先挙動により通信が失敗する場合がある．該当ホストでは [nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) の `my.networking.local-network` を有効化し，`networking.hosts` で `torii-chan.t3u.uk` を `192.168.0.128` へ直接解決する．

対象は拠点T 内の数台に限られるため，ローカル DNS サーバを立てず `hosts` で解決し，追加コンポーネントと外部 DNS への影響を避ける．

## オーバーレイメッシュ層 (Nebula)

ノードの Nebula IP とグループは [lib/fleet.nix](../../lib/fleet.nix) の `hosts.<name>.nebula` (導出された `nebula.nodes`) が唯一の定義元であり，NixOS 設定 ([nixos/networking/nebula.nix](../../nixos/networking/nebula.nix)) と運用スクリプト ([scripts/nebula/lib/fleet.ysh](../../scripts/nebula/lib/fleet.ysh)) が同じ値を読む．新規ノードはこの台帳へ追記し，`octet` を割り当て IP の第 4 オクテットと一致させる．

| ホスト名 | Nebula IP | 拠点 / 内部 LAN | グループ | 役割 |
| :--- | :--- | :--- | :--- | :--- |
| `torii-chan` | `10.0.0.1` | 拠点T (`192.168.0.128`) | `mgmt` | プライマリ Lighthouse & Relay，エッジゲートウェイ (Orange Pi Zero 3) |
| `torii-chan-gcp` | `10.0.0.1` (稼働時のみ引き継ぐ) | GCP 大阪 (`asia-northeast2-a`) | `mgmt` | オンデマンド待機 VM (通常時 `TERMINATED`) |
| `sando-kun` | `10.0.0.2` | 拠点A (`192.168.42.x`) | `mgmt` | 汎用タワーサーバー (レガシー BIOS) |
| `kagutsuchi-sama` | `10.0.0.3` | 拠点A (`192.168.42.x`) | `mgmt` | 計算サーバー，Restic 保管庫 |
| `shosoin-tan` | `10.0.0.4` | 拠点A (`192.168.42.x`) | `mgmt, app` | Minecraft，Discord Bridge，ZFS ストレージ |
| `BrokenPC` | `10.0.0.100` | 拠点A / モバイル | `mgmt, app` | サブ機 (可搬ノートPC)，ローカル LLM 推論 |
| `x1c7` | `10.0.0.101` | 拠点A / モバイル | `mgmt, app` | モバイルノートPC (ThinkPad X1C7) |

`torii-chan-gcp` は `hosts/torii-chan-gcp/` の独立ホストとして `networking.hostName = "torii-chan-gcp"` で構築する．段階 1 では `my.networking.nebula.nodeName = "torii-chan"` により Nebula IP (`10.0.0.1`)，証明書，ノード鍵を `torii-chan` と共有し，Nebula 層の独立化は次の変更で行う．

`torii-chan` と `torii-chan-gcp` は段階 1 で Nebula IP (`10.0.0.1`)，証明書，ノード鍵を排他共有する．Minecraft DNAT の転送先は `10.0.0.4` を直接参照する．SSH，リモートデプロイ，Restic バックアップは `<hostname>.internal` を参照し，内部 DNS が台帳の Nebula IP を返すため，ゲートウェイの稼働先が SBC と GCP VM で入れ替わっても接続先の名前は変わらない．

両者が同時稼働すると Nebula アドレスの二重化と DNAT 転送先の分裂を招くため，エッジ・外部公開・DNS 層のフェイルオーバー機構が排他を保証する．リモートデプロイ (`scripts/deploy/deploy.ysh`) は `torii-chan.internal` (`10.0.0.1`) の稼働先が SBC と GCP VM で入れ替わる状況に備え，展開前に `uname -m` と全ホストが出力する `/etc/nixos-config-name` の双方を検証する．

### 内部 DNS (`.internal`)

`my.networking.nebula.enable = true` のホストは `nixos/networking/internal-dns.nix` を自動で有効化する．`my.networking.nebula.isLighthouse = true` のすべてのホスト (`torii-chan` と，フェイルオーバー用に gateway プロファイルで Lighthouse を有効にする `torii-chan-gcp`) は，ノードの Nebula IP 上の `:53` で権威 CoreDNS を稼働し，`lib/fleet.nix` から生成した RFC1035 ゾーンで `<hostname>.internal` の A レコードを返す．Nebula ファイアウォールは `extraInbound` でポート 53 (proto `any`, host `any`) を許可する．

全 Nebula 有効ホストは `systemd-resolved` を有効化し，`nebula@nebula0.service` と `systemd-resolved.service` に依存する `nebula-internal-dns` oneshot ユニットが `nebula0` に Split DNS を設定する．設定内容は `resolvectl dns nebula0 <Lighthouse の Nebula IP>`，`resolvectl domain nebula0 ~internal`，`resolvectl default-route nebula0 false` であり，`.internal` の名前解決だけを Nebula 経由の CoreDNS へ送り，それ以外の名前解決は通常の設定を維持する．

生の Nebula IP を参照していた上位層の設定は `<hostname>.internal` へ移行済みである．[lib/fleet.nix](../../lib/fleet.nix) の `deploy.targets` は `just deploy` の SSH 先を `t3u@<hostname>.internal` とし，[home/programs/ssh.nix](../../home/programs/ssh.nix) は `HostName = <hostname>.internal` と `*.internal` を定義し，[hosts/shosoin-tan/services/backup.nix](../../hosts/shosoin-tan/services/backup.nix) は Restic のリモートリポジトリを `sftp:restic-shosoin@kagutsuchi-sama.internal:/mnt/data/backups/shosoin-tan` とする．[nixos/base/identity.nix](../../nixos/base/identity.nix) の `programs.ssh.knownHosts` は Nebula ノードであるサーバーの Nebula IP と `<hostname>.internal`，非常用 SSH FQDN の SSH ホスト鍵を固定する．`torii-chan-gcp` は段階 3 で Nebula ノードへ独立するまで `torii-chan-gcp.099102.xyz` のみを固定する．

同一 LAN 内のノード間は UDP ホールパンチング (`punchy.punch = true`, `punchy.respond = true`) で直接通信し，拠点間やモバイル回線は Lighthouse 兼 Relay の `torii-chan` が中継する．クライアント端末 (`BrokenPC`, `x1c7`) は拠点A の LAN とモバイル回線のどちらからでも同じ `10.0.0.x` 宛てまたは `<hostname>.internal` 名に接続でき，経路の違いを上位層へ漏らさない．

Nebula ファイアウォールは `mgmt` (全ノードの基本管理) と `app` (Minecraft，Discord Bridge，デスクトップ作業) の 2 グループで通信を分離する．管理用 SSH (TCP 22) は物理 LAN・WAN を遮断し，`nebula0` 上の `mgmt` ノード間のみに限定する ([nixos/profiles/tower-server/security.nix](../../nixos/profiles/tower-server/security.nix), [nixos/services/gateway/ssh.nix](../../nixos/services/gateway/ssh.nix))．

証明書の発行・失効・更新手順は [シークレット & 鍵運用](../operations/secrets.md) を参照する．

## エッジ・外部公開・DNS 層

| FQDN | 用途 | 更新主体 |
| :--- | :--- | :--- |
| `torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk` | ゲートウェイ入口・Minecraft 公開 (TTL 60s の A レコード) | Worker / `just gcp` |
| `torii-chan-sbc.t3u.uk` | 物理 SBC の現在 WAN IPv4 追跡 (切り戻しの参照元) | Worker |
| `099102.xyz` | 死活監視 WebSocket と管理 API (Worker Custom Domain) | 静的 ([workers/gcp-failover/cloudflare.config.ts](../../workers/gcp-failover/cloudflare.config.ts)) |
| `<hostname>.099102.xyz` | 非常用 Cloudflare Tunnel SSH (サーバー 5 台，ホストごとに専用 Tunnel，帯域外管理層) | 各サーバーの `cloudflared` |

本公開トラフィック (`t3u.uk`) と管理プレーン (`099102.xyz`) を別ドメインへ分離する．監視 Worker のエンドポイントと非常用 SSH の名前空間を本番ドメインから独立させることで，Worker まわりの設定変更・障害が本公開系の名前解決へ波及しない．`torii-chan-sbc.t3u.uk` はフェイルオーバー中も SBC の WAN IPv4 を追跡し続け，切り戻し時の DNS 復元値の参照元となる．

外部へ開く受信ポートは次の 2 つのみである．

| ポート / プロトコル | 対象 | 用途 | 定義元 |
| :--- | :--- | :--- | :--- |
| UDP 4242 | `torii-chan`, `torii-chan-gcp` | Nebula Lighthouse / Relay | [nixos/networking/nebula.nix](../../nixos/networking/nebula.nix), [terraform/main.tf](../../terraform/main.tf) |
| TCP 25565 | ゲートウェイ → `shosoin-tan` | Minecraft 外部公開 (DNAT) | [nixos/services/gateway/firewall.nix](../../nixos/services/gateway/firewall.nix), [terraform/main.tf](../../terraform/main.tf) |

`mc.t3u.uk:25565` へ届いた Minecraft トラフィックは，稼働中のゲートウェイの `networking.nat` により Nebula トンネル経由で `shosoin-tan` (`10.0.0.4:25565`) へ DNAT 転送する．戻り通信をゲートウェイ経由へ固定するため，`internalIPs = [ "10.0.0.4" ]` で MASQUERADE を適用する．転送先は Nebula 層の `10.0.0.1` の排他運用どおり固定アドレスを参照するため，SBC と GCP VM のどちらが稼働していても同じ転送先に届く．

外部公開系と管理系は次の役割分担でフェイルオーバーする．

1. 物理 SBC の `torii-chan-agent.service` ([nixos/services/gateway/heartbeat.nix](../../nixos/services/gateway/heartbeat.nix)) が `wss://099102.xyz/torii-chan/ws?role=sbc` へ常駐 WebSocket 接続を維持し，30 秒間隔の ping/pong による死活監視と `CF-Connecting-IP` による DDNS 更新を兼ねる．
2. Cloudflare Worker (`torii-chan-failover`) が接続時の受信ヘッダ `CF-Connecting-IP` の IPv4 変化を検知して DNS を更新する (`ddclient` は使わない)．
3. WebSocket 切断や無応答が続くと，Cron を使わず Durable Object Alarm のイベント駆動で Worker が `torii-chan-gcp` を起動し，本番 A レコードを GCP 側へ切り替える．
4. SBC の復旧が安定すると，Worker が先に GCP VM を `TERMINATED` まで停止し，停止を確認してから本番 A レコードを SBC の IPv4 へ復元する．

GCP 待機 VM は稼働中に `torii-chan-agent.service` が `wss://099102.xyz/torii-chan/ws?role=gcp` へ接続し，オンデマンドのシステムメトリクス応答のみを行う．`role=gcp` を死活判定・DDNS 更新から分離することで，VM 側の切断や応答失敗がフェイルオーバー状態を誤動作させない．

切り戻しの順序「VM 停止確認 → DNS 復元」は，Nebula 層における `10.0.0.1` の排他運用を守る必須条件である．TTL 60 秒の A レコードを VM 停止より先に戻すと，両者が同時に `10.0.0.1` を持ち，`10.0.0.1` を参照する全設定の転送先が分裂する．VM 停止を先に行うことで切り戻し途中の一貫性を保証する．

自動切替の閾値・状態管理パラメータ・手動切替・切り戻し手順は [GCP フェイルオーバー運用](../operations/gcp-failover.md) を参照する．

## 帯域外管理層 (Cloudflare Tunnel)

Nebula の証明書失効や Lighthouse 障害，Nebula ファイアウォールの設定ミスは Nebula 層の接続を失わせ，エッジ・外部公開・DNS 層を通じた通常の到達経路も使えなくなる．そこで全サーバー (5 台) に [nixos/services/emergency-ssh/default.nix](../../nixos/services/emergency-ssh/default.nix) の `cloudflared` を稼働させ，ホストごとに独立した Tunnel で `<hostname>.099102.xyz` への緊急 SSH を持つ．`torii-chan` は `torii-chan-sbc.099102.xyz` (`torii-chan-sbc-cf`)，`torii-chan-gcp` は `torii-chan-gcp.099102.xyz` (`torii-chan-gcp-cf`) を使い，フェイルオーバーで SSH 接続先や `known_hosts` が入れ替わらない．

`programs.ssh.knownHosts` は SSH 公開鍵を Nix で固定し，各サーバーの Nebula IP，`<hostname>.internal`，非常用 SSH FQDN を登録する．`torii-chan` は `10.0.0.1`，`torii-chan.internal`，`torii-chan-sbc.099102.xyz` に SBC の鍵のみ，`torii-chan-gcp.099102.xyz` に GCP VM の鍵のみを登録する．

この帯域外経路は Nebula にも `t3u.uk` にも依存せず，アウトバウンド HTTPS/QUIC 443 のみを使うため受信ポートを開かない．Nebula 層と公開系の双方が故障した状況でも，Cloudflare アカウントと Tunnel の名前解決が生きていればホストへ到達できる．接続コマンドは [非常用アクセスと緊急復旧](../operations/emergency-access.md) を参照する．

## 関連ドキュメント

- [目次](../README.md): 設計・運用ドキュメント一覧
- [設計メモ](design-notes.md): モジュール合成と variants の設計判断
- [GCP フェイルオーバー運用](../operations/gcp-failover.md): 切替・切り戻し・イメージ更新の実行手順
- [非常用アクセスと緊急復旧](../operations/emergency-access.md): Cloudflare Tunnel 経由の帯域外アクセスと緊急復旧手順
- [シークレット & 鍵運用](../operations/secrets.md): Nebula 証明書の発行と失効
