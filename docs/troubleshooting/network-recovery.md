# ネットワーク障害トラブルシューティング

Nebula メッシュ VPN 不通，物理 LAN からの SSH 遮断，同一ルータ同居時の NAT loopback 障害，RTC なし SBC の時刻ズレによる Nebula 起動失敗の切り分けと復旧手順．

| 障害種別 | エラー兆候 | 影響ホスト | 初動対応 |
| :--- | :--- | :--- | :--- |
| Nebula メッシュ不通 | `ssh: connect to host 10.0.0.X port 22: Connection timed out`, `Destination Host Unreachable` | 全ホスト | Cloudflare Tunnel 経由の帯域外アクセス (`ssh <hostname>-cf`)，`nebula@nebula0` 再起動，Lighthouse 停止時は GCP 切替 |
| 物理 LAN からの SSH 遮断 | `ssh: connect to host 192.168.x.x port 22: Connection refused` | `shosoin-tan`, `kagutsuchi-sama`, `sando-kun`, `torii-chan` | Cloudflare Tunnel 経由の復旧，または物理コンソールでの `iptables -I` 一時開放 |
| 同一 LAN からの FQDN 接続不通 | `Handshake timed out`，`ping` が WAN IP を返して応答なし | 拠点T の LAN 内クライアント | `my.networking.local-network.enable = true` による LAN IP 直接解決 |
| RTC なし SBC の時刻ズレによる Nebula 起動失敗 | `nebula certificate for this host is expired` | `torii-chan` | `timedatectl` / `chronyc tracking` で時刻同期を確認し，`nebula@nebula0` を再起動 |

---

## 1. Nebula メッシュ不通

### 現象

```text
$ ssh t3u@10.0.0.X
ssh: connect to host 10.0.0.X port 22: Connection timed out

$ ping 10.0.0.X
From 10.0.0.1 icmp_seq=1 Destination Host Unreachable
```

### 原因

Nebula デーモンの停止，ノード証明書の期限切れ，Lighthouse (`torii-chan`) の停止のいずれかでメッシュ通信が途絶する．

### 切り分け・復旧手順

```mermaid
flowchart TD
    Start["障害検知 (Nebula 疎通不可)"] --> CheckOOB{"Cloudflare Tunnel<br>(*.099102.xyz) でログイン可能?"}
    CheckOOB -- Yes --> OOBRepair["帯域外アクセス経由で復旧作業<br>(nebula 再起動 / iptables / rollback)"]
    CheckOOB -- No --> CheckService{"nebula サービス稼働?<br>(物理コンソール接続時)"}
    CheckService -- No --> RestartService["systemctl restart nebula@nebula0.service"]
    CheckService -- Yes --> CheckCert{"証明書の有効期限切れ?"}
    CheckCert -- Yes --> RefreshCert["nebula-cert sign & 再配布"]
    CheckCert -- No --> CheckFirewall{"UDP 4242 受信許可?"}
    CheckFirewall -- No --> FixFW["ファイアウォール (iptables) / ルータの UDP 4242 開放"]
    CheckFirewall -- Yes --> CheckLighthouse{"Lighthouse (torii-chan) 稼働?"}
    CheckLighthouse -- No --> RescueLighthouse["just gcp status / auto status 確認<br>just gcp up で torii-chan-gcp へ切替<br>または物理 SBC 復旧"]
    CheckLighthouse -- Yes --> OtherNet["物理 NIC / ルーティング障害調査"]
```

#### 対策 1: Cloudflare Tunnel 経由の帯域外復旧

各サーバーは Cloudflare エッジに対して独立したアウトバウンドトンネルを確立しているため，Nebula メッシュやルータのインバウンドポート開放状態に依存せず到達できる．

1. PC の CLI から接続する．`~/.ssh/config` に `*-cf` エイリアスが設定済みであれば短い形式で接続し，未設定の場合は `ProxyCommand` を直接指定する．

   ```bash
   # Configured SSH alias
   ssh <hostname>-cf

   # Fallback without ~/.ssh/config alias
   ssh -o ProxyCommand="cloudflared access ssh --hostname <hostname>.099102.xyz" t3u@<hostname>.099102.xyz
   ```

2. スマートフォンや出先端末からは `https://<hostname>.099102.xyz` を開き，Cloudflare Access 認証 (OTP / SSO) を経て xterm.js ターミナルを操作する．
3. Nebula デーモンの状態を確認し，必要に応じて再起動する．

   ```bash
   sudo systemctl status nebula@nebula0.service
   sudo systemctl restart nebula@nebula0.service
   sudo journalctl -u nebula@nebula0.service -e --no-pager
   ```

4. ファイアウォールを一時的に開放し，LAN 側ポート 22 を暫定許可する．

   ```bash
   sudo iptables -I INPUT -p tcp --dport 22 -j ACCEPT
   ```

5. 直前の健全な世代へロールバックするか，設定を修正して再適用する．`torii-chan` の物理 SBC を復旧する場合は，起動メディアに応じて `.#torii-chan-hdd` または `.#torii-chan-sd` を指定する．

   ```bash
   sudo nixos-rebuild switch --rollback
   sudo nixos-rebuild switch --flake .#<hostname>
   ```

対象ホスト一覧と認証仕様は [非常用 SSH アクセス運用マニュアル (Cloudflare Tunnel)](../operations/emergency-cf-ssh.md) を参照する．

#### 対策 2: 物理コンソールからのサービス・証明書調査

Cloudflare Tunnel 経由の接続も不可能な場合は，実機に物理ディスプレイとキーボードを接続して調査する．

1. Nebula systemd ユニットの状態とログを確認する．

   ```bash
   sudo systemctl status nebula@nebula0.service
   sudo journalctl -u nebula@nebula0.service -e --no-pager
   ```

2. ノード証明書の有効期限 (`Not After`) と不整合を確認する．

   ```bash
   nebula-cert print -path hosts/<hostname>/nebula.crt
   ```

3. ファイアウォールとルータで UDP 4242 の受信許可を確認する．
4. Lighthouse (`torii-chan`) の稼働を確認する．物理 SBC が停止している場合は `just gcp status` および `just gcp auto status` で自動フェイルオーバー状態を確認し，必要に応じて `just gcp up` で `torii-chan-gcp` へ切り替える ([GCP フェイルオーバー運用マニュアル](../operations/gcp-failover.md)) か，物理 SBC を復旧する．

#### 対策 3: ノード証明書の再発行

証明書の期限切れや鍵の不整合が確認された場合は，[Nebula ノード証明書の発行と秘密鍵の登録](../operations/secret-management.md#step-7-nebula-ノード証明書の発行と秘密鍵の登録) の手順で再発行する．ノード秘密鍵は平文ステージング領域へ配置し，[平文ステージングの取り込み](../operations/secret-management.md#step-3-平文ステージングの取り込み) の手順で暗号化してから `just secret rekey` を実行する．公開証明書 `hosts/<hostname>/nebula.crt` は平文でコミットする．

---

## 2. 物理 LAN からの SSH 接続拒否

### 現象

```text
$ ssh t3u@192.168.x.x
ssh: connect to host 192.168.x.x port 22: Connection refused
```

### 原因

| 対象 | 設定ファイル | 遮断条件 |
| :--- | :--- | :--- |
| `shosoin-tan`, `kagutsuchi-sama`, `sando-kun` (`tower-server` プロファイル) | [nixos/profiles/tower-server/security.nix](../../nixos/profiles/tower-server/security.nix) | `services.openssh.openFirewall = false`．ポート 22 は Nebula インターフェース (`nebula0`, `trustedInterfaces`) 経由でのみ許可される |
| `torii-chan` (ゲートウェイ) | [nixos/services/gateway/ssh.nix](../../nixos/services/gateway/ssh.nix) | `my.services.gateway.restrictAccess = true` のとき `openFirewall = !cfg.restrictAccess` により物理ポート 22 を遮断する (`false` なら全インターフェースで許可) |

Nebula が停止すると，物理 LAN 経由の SSH 接続は一切不可となる．

> [!TIP]
> 物理ディスプレイとキーボードを接続する前に，[対策 1](#対策-1-cloudflare-tunnel-経由の帯域外復旧) の Cloudflare Tunnel 経由の復旧を試行する．アウトバウンドトンネルが稼働していれば物理作業なしで復旧できる．

### 切り分け・復旧手順

```mermaid
sequenceDiagram
    autonumber
    actor Admin as 管理者
    participant PC as 物理マシン (コンソール)
    participant FW as ファイアウォール (iptables)
    participant Term as 作業端末 (LAN)

    Admin->>PC: ディスプレイ & キーボードを直接接続
    Admin->>PC: TTY1 でログイン (t3u / root)
    Admin->>PC: sudo iptables -I INPUT -p tcp --dport 22 -j ACCEPT
    Note over PC,FW: 一時的に LAN ポート 22 を開放
    Admin->>Term: 作業端末へ戻る
    Term->>PC: ssh t3u@192.168.x.x (LAN 経由ログイン成功)
    Term->>PC: nebula@nebula0 障害調査・修復
    Term->>PC: sudo nixos-rebuild switch --flake .#hostname
    Note over PC,FW: ファイアウォールが安全な状態へ復元
```

#### 対策 1: 物理コンソール (TTY) へのログイン

1. 対象マシンに物理ディスプレイ (HDMI/DP) と USB キーボードを接続する．
2. ローカルコンソール (TTY) を表示し，初期セットアップ時に設定したパスワードで `t3u` または `root` としてログインする．画面が暗い場合は `Ctrl+Alt+F1` または `Ctrl+Alt+F2` を押す．

#### 対策 2: ポート 22 の一時開放

```bash
sudo iptables -I INPUT -p tcp --dport 22 -j ACCEPT
```

メモリ上のみの変更であり，再起動または `switch` でリセットされる．

#### 対策 3: 作業端末からのサービス復旧

```bash
# 作業端末から実行
ssh t3u@192.168.x.x
sudo systemctl restart nebula@nebula0.service
sudo journalctl -u nebula@nebula0.service -e
```

#### 対策 4: 恒久設定の再適用

原因を解消した後，設定を switch してファイアウォールを元の状態に戻す．`torii-chan` の場合は起動メディアに応じて `.#torii-chan-hdd` または `.#torii-chan-sd` を指定する．

```bash
sudo nixos-rebuild switch --flake .#<hostname>
```

---

## 3. 同一ルータ同居時の名前解決障害と NAT loopback 回避

### 現象

```text
$ getent hosts torii-chan.t3u.uk
<WAN IP>  torii-chan.t3u.uk

$ ping -c 1 torii-chan.t3u.uk
# 応答なし (同一 LAN 内から WAN IP 宛てのパケットがルータで破棄される)

$ journalctl -u nebula@nebula0.service | grep -i handshake
Handshake timed out
```

### 原因

多くの民生用ルータは，LAN 内端末が外部 WAN IP 宛てに送信したトラフィックを再び LAN 内の特定ホストへ折り返すヘアピン NAT (NAT Loopback) に対応しないか，初期設定で無効化されている．この場合，同一 LAN 内の端末が公開 FQDN (`torii-chan.t3u.uk`) を解決してルータの外部 WAN IP へアクセスすると，パケットがルータ側で破棄される．

デュアルスタック環境では IPv6 アドレス解決や glibc のアドレスソート規則 (RFC 3484/6724) により IPv6 宛先が優先され，不通となる場合もある．

### 切り分け・復旧手順

#### 対策 1: `my.networking.local-network` の有効化

[nixos/networking/local-network.nix](../../nixos/networking/local-network.nix) のローカルネットワーク最適化モジュールを有効化し，`/etc/hosts` 上でドメインを LAN 内プライベート IP へ直接解決させる．同一ルータ内に同居するホストの `hosts/<hostname>/default.nix` に追記する．

```nix
my.networking.local-network = {
  enable = true;
  # torii-chan の LAN IP (既定値: 192.168.0.128)
  toriiChanIp = "192.168.0.128";
};
```

| 設定項目 | 内容と効果 |
| :--- | :--- |
| `/etc/hosts` 上書き | `torii-chan.t3u.uk` を LAN IP (`192.168.0.128`) に紐付け，ルータの外部 WAN IP を経由せず直接通信する |
| `gai.conf` による IPv4 優先化 | `/etc/gai.conf` に `precedence ::ffff:0:0/96 100` を注入し，glibc の名前解決で IPv4 を優先する |

> [!NOTE]
> `my.networking.local-network.enable = true` を設定した拠点T の LAN 内ホストは `/etc/hosts` で `torii-chan.t3u.uk` を `192.168.0.128` へ固定解決するため，GCP フェイルオーバー時の Cloudflare DNS 切替には追従しない．

#### 対策 2: 設定の適用と検証

```bash
sudo nixos-rebuild switch --flake .#<hostname>

# 名前解決の確認 (192.168.0.128 が返ることを確認)
getent hosts torii-chan.t3u.uk
```

名前解決が LAN IP に切り替わった後，Nebula の疎通または対象ポートへの通信を確認する．

---

## 4. RTC なし SBC の時刻ズレによる Nebula 起動失敗

### 現象

```text
$ sudo journalctl -u nebula@nebula0.service -e --no-pager
level=error msg="Failed to load PKI from config" error="nebula certificate for this host is expired"
```

### 原因

`torii-chan` (Orange Pi Zero 3) にはハードウェア RTC が搭載されていないため，停電などの異常終了後に再起動すると，システムクロックが過去の時刻へ巻き戻る．`chrony` による NTP 同期が完了する前に `nebula@nebula0.service` が起動すると，ノード証明書の有効期間 (`Not Before` / `Not After`) との不整合により証明書期限切れエラーが発生し，Nebula が起動に失敗する．

[nixos/networking/nebula.nix](../../nixos/networking/nebula.nix) では `after = [ "time-sync.target" ]` と `wants = [ "time-sync.target" ]` を設定して NTP 同期後の起動を待つ．起動時に WAN や NTP サーバーへ到達できない場合や `time-sync.target` の待機がタイムアウトした場合は，時刻ズレのまま起動して本エラーが発生する．

### 切り分け・復旧手順

#### 対策 1: 時刻同期状態と systemd 依存関係の確認

対象ホスト (`torii-chan`) に帯域外 SSH (`ssh torii-chan-cf`) または物理コンソールでログインし，システム時刻・NTP 同期状態・ユニット依存関係を確認する．

```bash
timedatectl
chronyc tracking
systemctl show -p After,Wants nebula@nebula0.service
```

`timedatectl` の `System clock synchronized` が `no` である場合や，`chronyc tracking` の `Leap status` が `Not synchronised` である場合は，時刻未同期が原因である．`systemctl show` の出力に `time-sync.target` が含まれていることも併せて確認する．

#### 対策 2: NTP 同期の強制と Nebula 再起動

WAN 疎通を確認した後，`chrony` で即時時刻補正を実行し，`nebula@nebula0.service` を再起動する．

```bash
sudo chronyc makestep
timedatectl
sudo systemctl restart nebula@nebula0.service
sudo systemctl status nebula@nebula0.service
```

NTP 同期が進行しない場合は `sudo systemctl restart chronyd.service` を実行し，上位ルータの WAN 疎通と UDP 123 (NTP) の到達性を確認する．

---

## 関連ドキュメント
- [目次](../README.md) — 全ドキュメントの索引
- [非常用 SSH アクセス運用マニュアル (Cloudflare Tunnel)](../operations/emergency-cf-ssh.md) — Cloudflare Tunnel を用いた非常用帯域外 SSH アクセス
- [GCP フェイルオーバー運用マニュアル (torii-chan-gcp)](../operations/gcp-failover.md) — Lighthouse 停止時の GCP オンデマンド切替・自動フェイルオーバー運用
- [ネットワークアーキテクチャ設計](../architecture/network-topology.md) — Nebula メッシュネットワーク，IP 体系，DNS 設計
- [Orange Pi Zero 3 運用ガイド](../hardware/orange-pi-zero3.md) — torii-chan のハードウェア諸元と SBC 固有制約
- [シークレット & 鍵ライフサイクル管理](../operations/secret-management.md) — agenix-rekey, age, Bitwarden による鍵・暗号化管理方針
- [Nebula モジュール実装](../../nixos/networking/nebula.nix) — 本リポジトリの Nebula メッシュ VPN 定義
- [ローカルネットワーク最適化モジュール](../../nixos/networking/local-network.nix) — NAT loopback 回避と hosts / gai.conf 最適化
- [タワーサーバー セキュリティ設定](../../nixos/profiles/tower-server/security.nix) — tower-server プロファイルのファイアウォール・SSH 制限
- [ゲートウェイ ファイアウォール設定](../../nixos/services/gateway/firewall.nix) — ゲートウェイのファイアウォールおよびポート転送定義
