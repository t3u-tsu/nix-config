# ローカル LLM MoE 推論と BrokenPC 実機ベンチマーク

`BrokenPC` (VRAM 4 GiB / RAM 14 GiB) における `llama.cpp` MoE 推論の検証と実機ベンチマークの記録．GPU の分離設計の背景は [docs/hardware/brokenpc.md](../hardware/brokenpc.md) を参照する．

| 項目 | 要件・確認事項 |
| :--- | :--- |
| 対象ホスト | `BrokenPC` |
| CPU / RAM | AMD Ryzen 7 6800H (8 コア / 16 スレッド) / 14 GiB (NVMe swap 31 GiB) |
| GPU | NVIDIA GeForce RTX 3050 Ti Mobile (VRAM 4,096 MiB, CUDA 推論専用) + AMD Radeon 680M (描画) |
| upstream リビジョン | `llama.cpp` `1.0.0-dev` (ベンチマーク時点の flake rev `1719dbb`) |
| サービス定義 | [nixos/services/llama/default.nix](../../nixos/services/llama/default.nix)，[hosts/BrokenPC/services/llama.nix](../../hosts/BrokenPC/services/llama.nix) |

---

## 1. 結論

| 問い | 回答 | 判定 |
| :--- | :--- | :--- |
| MoE VRAM キャッシュ (`--moe-cache-mib`) の効果 | `1024` (gemma-4 / 32B 級は `512`) と `--moe-cache-cpu-share 0.0` でホットなエキスパートを VRAM へ保持すると，`LFM2.5-24B-A2B` は `6.23` → `14.45 tok/s` (約 2.3 倍)，軽量 MoE (`LFM2.5-8B-A1B`, `Ling-3.0-tiny`) は 4 倍超に高速化する | Confirmed |
| KV キャッシュ量子化 `q8_0` の効果 | `-ctk q8_0 -ctv q8_0` で精度劣化をほぼ抑えたまま容量を半減できる．`LFM2.5-24B-A2B` で 64K / 128K，`gemma-4-26B-A4B` で 64K，`G9v3-3B` で 32K が安定動作する | Confirmed |
| 最適スレッド数 | `-t 12 -tb 16` が最速である (`-t 4` で `3.65`, `-t 8` で `5.83`, `-t 12` で `6.99`, `-t 16` で `6.24 tok/s`)．12 スレッドでシステム RAM 帯域の飽和を避けられる | Confirmed |
| `--load-mode none` と `mmap` | 既定の `mmap` を維持する．14 GiB RAM で 12〜16 GiB モデルに `--load-mode none` + `-c 32768` を指定すると匿名メモリ確保で OOM が発生する．`mmap` なら OS がクリーンページを回収し Swap `0 kB` で動作する | Root Cause |
| `--cache-ram` 既定値 | `llama-server` のプロンプトキャッシュ RAM 上限は既定 `8192 MiB` であり，14 GiB RAM 環境では過大である．`-cram 1024` へ制限して OOM を防ぐ | Mitigated |
| `--spec-type ngram-cache` (投機的デコード) | 自由記述の日本語チャットでは受容率が `16.6〜18.9%` に留まり，検証負荷で `14.4` → `5.1〜7.1 tok/s` へ低下する．既定の無効が最適である | Ruled Out |

---

## 2. モデル比較

共通設定は `-t 12 -tb 16`．`llama.cpp` v1.0 系は `--fit on` と `-ngl auto` が既定で，Attention 層と KV キャッシュを VRAM に，大容量の MoE エキスパート重みをシステム RAM に置く細粒度オフロードが自動計算される．

| モデル | サイズ | 総 / 活性 | 最適条件 | Generation |
| :--- | :--- | :--- | :--- | :--- |
| `LFM2.5-24B-A2B-QAD-Q4_0` | 12.65 GiB | 24B / 2.45B | `-c 32768 -fitt 256 --moe-cache-mib 1024` | 14.45 tok/s |
| `LFM2.5-24B-A2B-QAD-Q4_0` | 12.65 GiB | 24B / 2.45B | `-c 65536 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 1024 --moe-cache-cpu-share 0.0` | 14.39 tok/s |
| `LFM2.5-24B-A2B-QAD-Q4_0` | 12.65 GiB | 24B / 2.45B | `-c 131072 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 768 --moe-cache-cpu-share 0.0` | 10.84 tok/s |
| `gemma-4-26B-A4B-it-UD-IQ4_XS` | 12.66 GiB | 26B / ~4B | `-c 65536 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 512 --moe-cache-cpu-share 0.0` | 4.77 tok/s |
| `ELYZA-32B-A3B-Q3_K_S` | 14.32 GiB | 32B / ~3.8B | `-c 16384 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 1024 --moe-cache-cpu-share 0.0` | 2.98 tok/s |
| `ELYZA-32B-A3B-IQ4_XS` | 16.37 GiB | 32B / ~3.8B | `-c 16384 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 512` | 1.97 tok/s |
| `LFM2.5-8B-A1B-Q4_0` | 4.6 GiB | 8B / 1B | `-c 32768 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 1024 --moe-cache-cpu-share 0.0` | 61.96 tok/s |
| `Ling-3.0-tiny-Q8_0` | 7.9 GiB | MoE (Q8) | `-c 32768 -ctk q8_0 -ctv q8_0 -fitt 256 --moe-cache-mib 1024 --moe-cache-cpu-share 0.0` | 46.23 tok/s |
| `Qwen3.5-9B-Q4_K_M` | 5.3 GiB | 9B Dense | `-c 32768 -ctk q8_0 -ctv q8_0 -fitt 256` | 6.18 tok/s |
| `G9v3-3B-Q4_K_M` | 1.8 GiB | 3B Dense | `-c 32768 -ctk q8_0 -ctv q8_0 -fitt 256` | 81.16 tok/s |

- ファイルサイズがほぼ同一 (`12.65` / `12.66 GiB`) の `LFM2.5-24B-A2B` と `gemma-4-26B-A4B` に約 3 倍の速度差が生じた．`LFM2.5-24B-A2B` は全 40 層のうち Attention が 10 層のみ (残り 30 層は ShortConv) のハイブリッド構造で活性 2.45B，`Q4_0` 形式のため，4 GiB VRAM に全 Attention/Conv 層と `1024 MiB` の MoE キャッシュが収まる．`gemma-4-26B-A4B` は全層 Attention・活性 ~4B・`IQ4_XS` 形式のため GPU 収容層が `20〜25` 層に留まる．
- `ELYZA-32B-A3B-IQ4_XS` (`16.37 GiB`) は物理 RAM (14 GiB) を超えるため NVMe リード律速となり `1.97 tok/s` に留まる．`Q3_K_S` (`14.32 GiB`) へ落とすと `2.98 tok/s` まで改善する．rev `1719dbb` には `llm-jp-harmony-v1` が統合済みであり，パッチなしで日本語思考が出力される．
- `-fitt 256` で空き VRAM マージンを `256 MiB` に詰め，`-ctk q8_0 -ctv q8_0` で KV キャッシュを半減させると，4 GiB VRAM での層収容と MoE キャッシュが両立する．

---

## 3. リソース使用状況

`LFM2.5-24B-A2B-QAD-Q4_0` における `--moe-cache-mib 1024` の有無による推移である．

| 条件 | CPU 使用率 | GPU 使用率 (電力) | VRAM | RSS | Swap |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--moe-cache-mib` なし | 918% | 2〜5% | 2,675 MiB | 13.06 GiB | 0 kB |
| `--moe-cache-mib 1024` | 146% | 65〜77% (32〜34 W) | 2,729 MiB | 12.7 GiB | 0 kB |

---

## 4. NixOS サービスとの対応

[nixos/services/llama/default.nix](../../nixos/services/llama/default.nix) は `my.services.llama` としてスレッド数，`cacheRam`，`sleepIdleSeconds` とモデルごとの `presets` (`ctxSize`, `cacheTypeK`, `cacheTypeV`, `fitTarget`, `moeCacheMib`, `moeCacheCpuShare` 等) を提供する．未設定のプリセット項目は INI から省略され，`llama-server` の `--fit` による自動メモリ割り当てが有効のままになる．本番のプリセット設定は [hosts/BrokenPC/services/llama.nix](../../hosts/BrokenPC/services/llama.nix) を参照する．

---

## 関連ドキュメント

- [目次](../README.md): 全ドキュメントの索引
- [BrokenPC ハードウェア制約](../hardware/brokenpc.md): BrokenPC の dGPU 障害と CUDA 推論専用運用の背景
