# ドキュメント索引

## 設計・ネットワーク
- [architecture/design-notes.md](architecture/design-notes.md): 設計判断ノート (優先度制御・variants・overlay 局所化)
- [architecture/network.md](architecture/network.md): ネットワーク構成・IP/ドメイン台帳・フェイルオーバー設計

## 運用手順
- [operations/secrets.md](operations/secrets.md): シークレット・鍵・証明書・Minecraft ローカル鍵管理
- [operations/adding-a-host.md](operations/adding-a-host.md): 新規ホスト追加・初期セットアップ手順
- [operations/emergency-access.md](operations/emergency-access.md): Cloudflare Tunnel 帯域外 SSH 非常用アクセス
- [operations/gcp-failover.md](operations/gcp-failover.md): GCP フェイルオーバー (`torii-chan-gcp`) 運用手順
- [operations/backup-and-zfs.md](operations/backup-and-zfs.md): Restic バックアップ復旧・ZFS Mirror 運用
- [operations/routine.md](operations/routine.md): 定期保守・GC・リモートビルド・Minecraft / Discord Bridge 運用

## ハードウェア・障害対応・調査
- [hardware/x1c7.md](hardware/x1c7.md): x1c7 (ThinkPad X1 Carbon Gen 7) のハードウェア制約・回避策
- [hardware/brokenpc.md](hardware/brokenpc.md): BrokenPC (HP Victus 16) のハードウェア制約・回避策
- [hardware/torii-chan.md](hardware/torii-chan.md): torii-chan (Orange Pi Zero3) のハードウェア制約・回避策
- [hardware/servers.md](hardware/servers.md): shosoin-tan / sando-kun のレガシー BIOS・ZFS 制約
- [hardware/brother-dcp750cn.md](hardware/brother-dcp750cn.md): Brother DCP-750CN の印刷・スキャナー制約
- [troubleshooting.md](troubleshooting.md): 障害切り分け・緊急復旧リファレンス
- [research/local-llm-moe-inference.md](research/local-llm-moe-inference.md): ローカル LLM MoE 推論ベンチマーク・最適化知見

## 関連
- [README.md](../README.md) / [README.ja.md](../README.ja.md): リポジトリ概要・クイックスタート
- [AGENTS.md](../AGENTS.md): エージェント共通ガイド
- [documentation-guide](../.agents/skills/documentation-guide/SKILL.md): ドキュメント執筆・保守ガイドライン
