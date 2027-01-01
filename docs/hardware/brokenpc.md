# BrokenPC (HP Victus 16)

## dGPU 3D 障害と CUDA 生存

RTX 3050 Ti Mobile の 3D レンダリングは物理破損している．高負荷 3D レンダリングで OpenGL は `libnvidia-glcore.so` 内の `SIGSEGV`，Vulkan は GPU ハング (画面フリーズとドライバのリセットタイムアウト) を起こす．

`glmark2` は完走し，VRAM の 90% 以上を確保するメモリストレステストも通過するため，破損は 3D パイプラインとテクスチャアップロード回路に限られる．行列積 (GEMM) と Tensor コアは正常である．

描画はすべて AMD Radeon 680M iGPU へ寄せる (`my.services.desktop.gaming.nvidiaOffload.enable = false` を維持)．dGPU は CUDA 推論専用とし，[hosts/BrokenPC/default.nix](../../hosts/BrokenPC/default.nix) で `cudaCapabilities = [ "8.6" ]` を指定して [hosts/BrokenPC/services/llama.nix](../../hosts/BrokenPC/services/llama.nix) の `llama-server` が CUDA オフロードで使用する．

アイドル時はオープンカーネルモジュールと RTD3 (`powerManagement.finegrained = true`) で dGPU の電源を遮断し，推論リクエスト途絶から 300 秒 (`sleepIdleSeconds`) でモデルを解放して `suspended` 状態へ戻す．チューニングの実測値は [ローカル LLM MoE 推論](../research/local-llm-moe-inference.md) を参照する．

モデルプリセット (`presets`) では全モデルで `ngl` と `ncmoe` を省略し，`llama-server` の `--fit` によるレイヤ配分の自動決定を有効にする．各プリセットは `ctxSize` (16384〜65536)，KV キャッシュ量子化 (`cacheTypeK` / `cacheTypeV` = `q8_0`)，`fitTarget = 256` (VRAM 余裕 256 MiB) を指定する．MoE モデルは加えて `moeCacheMib` (512 または 1024) と必要に応じて `moeCacheCpuShare = 0.0` を指定する．

## 描画の iGPU 固定 (WLR_DRM_DEVICES)

Niri のプライマリ DRM デバイスを AMD iGPU へ固定するため，`WLR_DRM_DEVICES` に `/dev/dri/by-path/pci-0000:07:00.0-card` (AMD iGPU) と `/dev/dri/by-path/pci-0000:01:00.0-card` (NVIDIA dGPU) を PCI バスアドレスの by-path シンボリックリンクで指定する．`card0` / `card1` の番号はカーネルのモジュール初期化順序でブートごとに入れ替わるため，動的デバイス名では AMD iGPU がプライマリレンダラに選ばれる保証がない．

環境変数は `niri.service` のユーザーユニットドロップインで渡す．NixOS システムモジュール側で `systemd.user.services.niri` を定義すると niri パッケージ提供の既定 Unit が丸ごと上書きされ `ExecStart` 行が欠落する．`/etc/systemd/user` は Nix store へのシンボリックリンクであり `environment.etc` での追記もできないため，[hosts/BrokenPC/default.nix](../../hosts/BrokenPC/default.nix) 内の Home Manager 設定経由で `xdg.configFile."systemd/user/niri.service.d/wlr-drm-devices.conf"` を配置する．

## nvidia-smi による dGPU 復帰

`nvidia-smi` の実行はドライバ経由で dGPU を D0 (稼働状態) へ復帰させる．アイドル状態の確認には sysfs を参照する．

```bash
# suspended であれば電源遮断中
cat /sys/bus/pci/devices/0000:01:00.0/power/runtime_status
# サスペンド状態の累積時間 (ミリ秒)
cat /sys/bus/pci/devices/0000:01:00.0/power/runtime_suspended_time
```

## タッチパッド凍結と EC ハードリセット

Synaptics タッチパッド (`SYNA32CD:00`) は AMD DesignWare I2C バス (`AMDI0010:03`) 上にあり，コントローラが runtime autosuspend へ入ると凍結する．udev ルールで `power/control` を `on` に固定し，`powerManagement.resumeCommands` で復帰時にリセットする．稼働中の復旧は `just hardware restart-touchpad` または `ysh scripts/hardware/restart-touchpad.ysh` を実行する．

電源投入後に黒画面とファン全回転のまま固まる場合は，マザーボード (`8A22`) の EC ステートハングである．AC 充電器を外し，電源ボタンを 20〜30 秒押し続けて EC をハードリセットする．

## 関連ドキュメント

- [目次](../README.md): 全ドキュメントの索引
- [ローカル LLM MoE 推論](../research/local-llm-moe-inference.md): BrokenPC の CUDA 推論ベンチマークとチューニング
