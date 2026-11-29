# NixOS 設定リポジトリ 設計・運用ドキュメント

システム全体のアーキテクチャ設計仕様，運用手順書，ハードウェア固有ガイド，およびトラブルシューティング情報．

## ドキュメント一覧

### 1. [アーキテクチャ設計](architecture/)
- [architecture/overview.md](architecture/overview.md) — リポジトリの層構成とモジュール評価フロー
- [architecture/network-topology.md](architecture/network-topology.md) — 3 通信プレーン，Nebula メッシュ，ドメイン・DNS 設計，GCP フェイルオーバー，セキュリティ境界
- [architecture/flake-and-modules.md](architecture/flake-and-modules.md) — Flake 構成，`mkSystem`, `my.*` オプション設計原則

### 2. [運用手順書](operations/)
- [operations/adding-a-host.md](operations/adding-a-host.md) — 新規マシンの追加・初期セットアップの標準手順
- [operations/secret-management.md](operations/secret-management.md) — agenix-rekey / age / Bitwarden 鍵ライフサイクル，証明書更新
- [operations/backup-and-restore.md](operations/backup-and-restore.md) — Restic バックアップ運用，障害時完全復旧 (DR) 手順
- [operations/emergency-cf-ssh.md](operations/emergency-cf-ssh.md) — Cloudflare Tunnel を用いた非常用 SSH アクセス手順 (帯域外管理)
- [operations/gcp-failover.md](operations/gcp-failover.md) — GCP (大阪) オンデマンドフェイルオーバー (`torii-chan-gcp`) の構築・切替・更新手順
- [operations/maintenance.md](operations/maintenance.md) — 日次自動更新，ガベージコレクション，定期保守

### 3. [ハードウェア固有ガイド](hardware/)
- [hardware/thinkpad-x1c7.md](hardware/thinkpad-x1c7.md) — ThinkPad X1C7: 電源管理，指紋認証，オーディオワークアラウンド
- [hardware/hybrid-gpu.md](hardware/hybrid-gpu.md) — BrokenPC: AMD + 故障 NVIDIA ハイブリッド GPU 分離，CUDA/LLM オフロード
- [hardware/orange-pi-zero3.md](hardware/orange-pi-zero3.md) — torii-chan: Allwinner H618 SBC, U-Boot，低スペック制約
- [hardware/storage-zfs.md](hardware/storage-zfs.md) — shosoin-tan / sando-kun: レガシー BIOS ブート，ZFS Mirror 保守・リビルド

### 4. [トラブルシューティング](troubleshooting/)
- [troubleshooting/build-and-deploy.md](troubleshooting/build-and-deploy.md) — ビルド・評価・キャッシュ・デプロイ失敗時
- [troubleshooting/secrets-and-auth.md](troubleshooting/secrets-and-auth.md) — シークレット復号エラー，private input 認証エラー
- [troubleshooting/network-recovery.md](troubleshooting/network-recovery.md) — Nebula 不通，Lighthouse フェイルオーバー，SSH 遮断，NAT loopback，RTC なし SBC の時刻ズレ復旧
- [troubleshooting/emergency-recovery.md](troubleshooting/emergency-recovery.md) — 世代ロールバック，インストーラ USB レスキュー

### 5. [調査ノート](research/)
実機検証に基づく調査記録．
- [research/local-llm-moe-inference.md](research/local-llm-moe-inference.md) — BrokenPC (4 GiB VRAM / 14 GiB RAM) における `llama.cpp` MoE 推論最適化と実機ベンチマーク

---

## 関連ドキュメント
- [ルート概要](../README.md) — リポジトリ全体の構成とクイックスタート
- [日本語概要](../README.ja.md) — 日本語版リポジトリ概要
- [エージェント行動規範](../AGENTS.md) — 全作業エージェント共通の運用ガイド
- [執筆・保守ガイド](../.agents/skills/documentation-guide/SKILL.md) — ドキュメントの執筆・構造化ガイドライン
- [タスク台帳](../TODO.md) — リポジトリの未完了タスク・ロードマップ
