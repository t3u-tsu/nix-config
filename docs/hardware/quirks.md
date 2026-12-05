# ハードウェア固有の制約と回避策

ホストおよび周辺機器ごとの，仕様表とコード定義から読み取れない制約 (Why) と回避策の記録．設定の定義はリンク先のコードを参照する．

| ホスト/領域 | トピック | 要点 |
| :--- | :--- | :--- |
| x1c7 | [バッテリー充電閾値と BMS 劣化](#11-バッテリー充電閾値と-bms-劣化) | 閾値 75/80%．劣化 BMS は残量急落・急増，再調整前に upower を停止 |
| x1c7 | [Secure Boot 文鎮化と Thunderbolt BIOS](#12-secure-boot-文鎮化と-thunderbolt-bios) | カスタム鍵の自己登録は文鎮化リスク．Thunderbolt BIOS Assist Mode も無効 |
| x1c7 | [throttled とファン制御](#13-throttled-とファン制御) | EC の過早スロットリングへ throttled で PL1/PL2 を調律．thinkfan は不採用 |
| x1c7 | [TrackPoint とタッチパッド (Elan)](#14-trackpoint-とタッチパッド-elan) | Elan 製には `hardware.trackpoint` が効かない．Niri 側で調整 |
| x1c7 | [指紋認証 (fprintd と PAM)](#15-指紋認証-fprintd-と-pam) | PAM 評価順の調整とサスペンド前の fprintd 停止，autosuspend 二重防止 |
| x1c7 | [オーディオ・ミュート LED (ALSA UCM)](#16-オーディオミュート-led-alsa-ucm) | HDMI 接続で内蔵スピーカー消失．UCM パッチで回避し LED は ALSA トリガへ |
| x1c7 | [ハイバネーション (swapfile)](#17-ハイバネーション-swapfile) | `boot.resumeDevice` 未指定で logind の拒否を回避 |
| x1c7 | [メモリ・スワップ (OOM 回避)](#18-メモリスワップ-oom-回避) | zram 優先と watermark チューニングで並列ビルドの OOM を回避 |
| x1c7 | [スリープ・電源の注意](#19-スリープ電源の注意) | S3 固定は BIOS 側，LidSwitch は lock，governor は powersave 強制 |
| BrokenPC | [dGPU 3D 障害と CUDA 生存](#21-dgpu-3d-障害と-cuda-生存) | 3D 回路のみ物理破損，GEMM は正常．描画は iGPU，dGPU は CUDA 推論専用 |
| BrokenPC | [描画の iGPU 固定 (WLR_DRM_DEVICES)](#22-描画の-igpu-固定-wlr_drm_devices) | プライマリ DRM を by-path で固定．ドロップインは Home Manager 経由 |
| BrokenPC | [nvidia-smi による dGPU 復帰](#23-nvidia-smi-による-dgpu-復帰) | `nvidia-smi` 実行で dGPU が起きる．アイドル確認は sysfs を参照 |
| BrokenPC | [タッチパッド凍結と EC ハードリセット](#24-タッチパッド凍結と-ec-ハードリセット) | I2C autosuspend による凍結．電源投入後の固まりは EC ハードリセット |
| torii-chan | [USB HDD ルートの安定化](#31-usb-hdd-ルートの安定化) | JMS583 は UAS 無効化 + `rootdelay=10`．ルートは HDD，SD は `/boot` のみ |
| torii-chan | [HDD の APM と SMART 監視](#32-hdd-の-apm-と-smart-監視) | `hdparm -B 255` でヘッド退避を抑止．smartd は `-d sat` で明示 |
| torii-chan | [Allwinner カーネルのサンドボックス制約](#33-allwinner-カーネルのサンドボックス制約) | namespace/seccomp が不完全で `sandbox = false` が必須．4 GB スワップ |
| torii-chan | [RTC なしによる時刻ズレ](#34-rtc-なしによる時刻ズレ) | 異常終行後に時計が巻き戻り，Nebula が証明書エラーで起動失敗 |
| shosoin-tan / sando-kun | [MBR ブートと by-id 指定](#41-mbr-ブートと-by-id-指定) | Legacy BIOS の MBR ブート．GRUB 書込先は by-id で固定 |
| shosoin-tan / sando-kun | [ZFS の hostId と forceImportRoot](#42-zfs-の-hostid-と-forceimportroot) | hostId は必須，`forceImportRoot = false` を全ホスト共通で明示 |
| 周辺機器 | [Brother DCP-750CN の印刷](#51-brother-dcp-750cn-の印刷) | 読み取り専用 store でもジョブごとオプションが機能する構成 |
| 周辺機器 | [Brother スキャナー (brscan2)](#52-brother-スキャナー-brscan2) | 実行時登録は不可のため，ビルド時に cfg を生成 |
| 周辺機器 | [Neovim Julia LSP の sysimage](#53-neovim-julia-lsp-の-sysimage) | sysimage ビルドで初回起動数十秒を短縮 |

---

## 1. x1c7 (ThinkPad X1 Carbon Gen 7)

### 1.1 バッテリー充電閾値と BMS 劣化

AC 常時接続でのバッテリーセル劣化を抑えるため，[hosts/x1c7/services/power.nix](../../hosts/x1c7/services/power.nix) で開始 75% / 停止 80% の充電閾値を設定する．TLP が起動時に `charge_control_start_threshold` / `charge_control_stop_threshold` へ書き込み，値は EC が保持する．S3 中も EC へ給電されるため閾値は維持され，`tlp fullcharge` 等で一時解除しても次回起動時の `tlp.service` または `sudo tlp setcharge` で設定値へ戻る．

搭載バッテリー (`5B10W13930`，設計容量 51 Wh) は 445〜450 サイクル時点で次の劣化挙動を実測した．

| 項目 | 設計値 | 実測値 (経年劣化時) |
| :--- | :--- | :--- |
| 内部抵抗 | 約 100〜150 mΩ | 約 430〜750 mΩ (代表値 708 mΩ) |
| 実効放電エネルギー | 51 Wh | 軽〜中負荷 (6〜16 W) 約 18〜21 Wh，高負荷 (22.8 W) 約 10.3〜12.9 Wh |
| `energy_full` 報告値 | 劣化に応じて減少 | 未調整時 50.99 Wh (99.98% 固定)，再調整後 15.78 Wh (30.9%) |

75-80% 閾値運用では BMS の学習サイクルが未完のまま `energy_full` が過大値に固定される．残量表示は次のように跳ぶ．

- 放電時の急落 (72% → 6% 等): 並列ビルド等で消費電力が急増すると端子電圧が降下し，BMS の放電下限判定電圧 (EDV2，約 13.18 V) を下回った時点で残量が 6% へ強制ラッチされる．内部抵抗の増大による物理的な電圧サグである．
- 充電時の急増 (36% → 100% 等): 高内部抵抗により端子電圧が早期に上限 (約 17.35 V) へ達し，テーパー電流下限 (約 0.16 A) への到達が早まる．`energy_full` が未調整の過大値のままだと，80% 停止閾値へ達する前に満充電判定が成立する．

容量計の再調整には `sudo tlp recalibrate` を使うが，本ホストは `services.upower.criticalPowerAction = "Hibernate"` を設定しているため，UPower が稼働したまま強制放電すると放電終盤にハイバネーションを発動して再調整を中断する．`systemctl stop upower` は D-Bus 呼び出しで自動再起動するため，ランタイムマスクで停止する．

```bash
sudo systemctl mask --now --runtime upower
sudo tlp recalibrate BAT0
# 完了後
sudo systemctl unmask --runtime upower
sudo systemctl start upower
```

閾値の一時解除コマンドと，設定値への復帰手段は次のとおりである．

| コマンド | 動作 | 復帰手段 |
| :--- | :--- | :--- |
| `sudo tlp fullcharge` | ベンダー既定値 (96/100) を一時適用し 100% まで充電する | 次回起動時または `sudo tlp setcharge` |
| `sudo tlp chargeonce` | 開始閾値を停止閾値の直前 (79%) へ引き上げ，設定済みの停止閾値 (80%) まで充電する (残量が 79% 超の場合はエラー終了) | 同上 |

Lenovo 機の `tlp resume` は，スリープ中に AC 給電状態が変化した場合と EC をリセットする機種に限り閾値を書き戻す．通常の S3 復帰では値が変化しない．

### 1.2 Secure Boot 文鎮化と Thunderbolt BIOS

カスタム Secure Boot 鍵 (PK/KEK/db) の自己登録は行わない．本機種は BIOS の Setup Mode でカスタム鍵を登録するとマザーボードが POST に失敗し，**永久に起動不能 (文鎮化) になる**リスクが報告されている (Arch Linux Wiki の警告)．

BIOS の `Config -> Thunderbolt 3 -> Thunderbolt BIOS Assist Mode` も無効のまま運用する．Linux カーネル 4.13 以降のネイティブ管理と競合し，過去の特定ファームウェアで不具合や起動障害を起こすためである．

### 1.3 throttled とファン制御

Lenovo の EC ファームウェアは仕様値より早いスロットリングを課すため，[throttled](https://github.com/erpalma/throttled) を運用する ([hosts/x1c7/services/power.nix](../../hosts/x1c7/services/power.nix))．AC 時は PL1 25 W / PL2 35 W / Trip 90 ℃，バッテリー時は PL1 15 W / PL2 25 W / Trip 85 ℃ に調律する．Whiskey Lake 世代は BIOS により MSR 0x150 への書き込みがロックされているため，電圧オフセットの指定は除外する．

Nix store 内の設定ファイルは更新しても mtime が変化しないため，throttled の Autoreload は発火しない．設定変更後は手動で再起動する．

```bash
sudo systemctl restart throttled
```

ファン制御を thinkfan に委ねない．thinkfan は hwmon の `pwm1_enable` を手動制御へ切り替え，EC のファンカーブを無効化する．手動制御中は throttled が許可する PL2 バースト (AC 35 W) に対してファン回転が追従せず，発熱の蓄積がサーマルトリップや筐体温度の上昇を招く．ファン制御は EC (`platform_profile`) に，CPU 側の電力上限は throttled の PL1/PL2 に分離する．

### 1.4 TrackPoint とタッチパッド (Elan)

本機の TrackPoint は Elan 製 (`ETPS/2 Elantech TrackPoint`) であり，`hardware.trackpoint` は適用されない．nixos-hardware が有効化するこのモジュールは Synaptics 製を前提とし，`TPPS/2 IBM TrackPoint` の serio 属性 (`sensitivity`, `speed`, `press_to_select`) を udev で書き換える設計である．Elan 製は serio 属性を公開せずデバイス名も一致しないため設定が反映されず，X11 の `inputClassSections` も Niri では読まれない．

TrackPoint とタッチパッドは [Niri の入力設定](../../home/desktop/niri/config.kdl) で調整する: `accel-profile "flat"` でスティック押し込み量と移動量を比例させ，`scroll-method "on-button-down"` + `scroll-button 274` (`BTN_MIDDLE`) でセンターボタン押下中のスクロールへ変換し，タッチパッドは `dwtp` で TrackPoint 操作中の誤入力を無効化する．割り当ては `libinput list-devices | grep -A4 -E "TrackPoint|Touchpad"` で確認する．

### 1.5 指紋認証 (fprintd と PAM)

内蔵指紋リーダーは Synaptics Prometheus (`06cb:00bd`)，match-on-chip でテンプレートはデバイス内に保存される．[hosts/x1c7/default.nix](../../hosts/x1c7/default.nix) と [greetd.nix](../../nixos/services/desktop/greetd.nix) でサービスごとに PAM スタックを調整する．

- NixOS 既定では `pam_fprintd` (order 11400) が `pam_unix` (11700) より先に評価され，指を置かない場合にパスワード入力が最大 30 秒ブロックされる．
- `sudo` / `polkit-1`: 評価順序を維持したまま `max-tries = 3`, `timeout = 5` へ短縮する．5 秒のタイムアウトまたは 3 回の照合失敗で即座にパスワード入力へフォールバックする．
- `greetd`: `pam_fprintd` を `pam_unix` の直後 (`unix.order + 10`) へ配置し，空または不一致のパスワード送信時に指紋認証へ移行する．グリーター側の `auth.allow_empty_password = true` が前提である．キーリング解錠は [oo7.nix](../../nixos/services/desktop/oo7.nix) の `oo7-daemon` が `systemd-creds` (TPM2) で行うため，PAM による `PAM_AUTHTOK` 連携は不要である．
- `login`: Noctalia のロック画面は D-Bus 経由で `net.reactivated.Fprint` を直接呼び，成功時は PAM を介さず解錠する．ロック画面が使う `login` サービスからは `fprintd` を除外し，パスワード入力時の重複要求を防ぐ (TTY コンソールログインでも指紋は無効)．

`fprintd.service` は `Type=dbus` で未使用のまま 30 秒で終了するため，`systemctl status fprintd` が常時 `inactive` でも異常ではない．必要時に systemd が D-Bus 経由で自動起動する．

サスペンド直前に画面ロックが走ると，Noctalia が fprintd の Claim / VerifyStart を保持したままスリープし，USB 再列挙後に `AlreadyInUse` や `No such device [-4]` で応答しなくなる．`systemd.services.fprintd-pre-sleep` を `sleep.target` の前に置いて `fprintd.service` を停止する．停止処理は `TimeoutStopSec = "5s"` に制限し，復帰時は `ExecStartPre` の `udevadm settle --timeout=5` で USB 再列挙の完了を待ってから D-Bus activation のデバイス探索を始める．

リーダーの USB autosuspend は二重に防止する．TLP の `USB_DENYLIST = "06cb:00bd"` に加え，udev ルールで `ATTR{power/control}="on"` と `ATTR{power/persist}="0"` を明示する．`persist=0` の強制は，persist=1 を保持した既存セッションが復帰後もその値を維持する経路を塞ぐためである．libfprint は resume 時の reset / replug を unplug として扱いデバイスを再生成するため，persist を 1 に固定すると古い USB ハンドルが残る．

ログ上の次のメッセージは異常ではない．`Failed to match fingerprint` は未登録の指や置き方による `verify-no-match` の正常通知である．デバイス初期化後の初回 probe で `Device responded with error` (SENSOR_CMD_GET_VERSION 応答 status 789) が出るが，Synaptics ドライバが 1 回の即時リトライで成功する．復帰時の `xhci_hcd ... USBSTS 0x401` も上記の再取得構成で実害はない．

指紋の登録と検証は次で行う．

```bash
fprintd-enroll                        # 現在のユーザーの右手人差し指を登録
fprintd-enroll -f left-index-finger   # 特定の指を指定して登録
fprintd-verify
fprintd-list "$USER"
```

Noctalia Greeter は非特権ユーザー (`greeter`) で動作するため，権限 `0700` のユーザーホーム内にある壁紙ファイルを直接読めない．`systemd.services.noctalia-greeter-wallpaper` が壁紙を `/var/lib/noctalia-greeter/wallpaper.jpg` へコピーして解決する ([greetd.nix](../../nixos/services/desktop/greetd.nix))．

### 1.6 オーディオ・ミュート LED (ALSA UCM)

Intel SOF HDA 環境で HDMI を接続すると，ALSA UCM が Headphones プロファイルを誤って利用可能状態へ遷移させる．Headphones の `PlaybackPriority` が内蔵 Speaker (200) より高いため，PipeWire と WirePlumber が内蔵スピーカーを不要な代替デバイスと判定して破棄し，HDMI 接続中は音が出なくなる．

[hosts/x1c7/services/audio.nix](../../hosts/x1c7/services/audio.nix) は `alsa-ucm-conf` にパッチを当てる．HDMI 出力と Headphones に `ConflictingDevice` を指定して排他化し，内蔵スピーカーの `PlaybackPriority` を 200 から 900 へ引き上げて常に選択可能なプライマリシンクとして維持する．PipeWire と WirePlumber の双方が ALSA カードを直接開いて UCM を参照するため，両サービスへ環境変数 `ALSA_CONFIG_UCM2` を渡す．片方のみに設定すると未パッチの UCM が読み込まれ，スピーカーが再び消失する．

ミュート LED (`platform::mute` / `platform::micmute`) は HDA コーデックドライバの LED トリガ `audio-mute` / `audio-micmute` に割り当てる．ALSA ミキサーのスイッチ状態が LED へ反映され，PipeWire のミュート操作も ALSA ミキサーを経由するため，同期用のデーモンや udev ルールは不要である．

```bash
grep -H . /sys/class/leds/platform::mute/trigger /sys/class/leds/platform::micmute/trigger
wpctl set-mute @DEFAULT_AUDIO_SINK@ toggle
```

出力中の `[audio-mute]` / `[audio-micmute]` が現在のトリガであり，ミュート操作で LED が連動すれば有効である．

### 1.7 ハイバネーション (swapfile)

`boot.resumeDevice` は指定しない．スワップはルートパーティション直下のファイル (`/var/lib/swapfile`) であり，`boot.resumeDevice` にルートパーティションを指定するとカーネルコマンドラインに `resume=<partition>` が付与され，logind が「有効なスワップデバイスではない」としてハイバネーションを拒否する．UEFI + systemd initrd 環境では `systemd-sleep` がスワップファイルを特定して `HibernateLocation` EFI 変数へ記録し，次回起動時に `systemd-hibernate-resume` がオフセットを読み出して復元する．よって [hosts/x1c7/hardware.nix](../../hosts/x1c7/hardware.nix) では `boot.resumeDevice` を指定しない．バッテリー枯渇時の保護として `services.upower.criticalPowerAction = "Hibernate"` を設定する ([hosts/x1c7/services/power.nix](../../hosts/x1c7/services/power.nix))．

### 1.8 メモリ・スワップ (OOM 回避)

16 GB 物理メモリ環境で `rustc`, `nix`, `zig` 等の並列ビルド (最大 8 スレッド) を実行すると，単一プロセスが約 10 GB の無名メモリを消費し OOM Killer が頻発する．[hosts/x1c7/hardware.nix](../../hosts/x1c7/hardware.nix) のチューニングは次の意図による．

| 項目 | 設定値 | 意図 |
| :--- | :--- | :--- |
| zram | `memoryPercent = 100`, `priority = 100` | メモリ内圧縮スワップを最優先で使用する |
| Swapfile | 16 GiB (`/var/lib/swapfile`) | RAM 全体を退避可能なサイズを確保する (ハイバネーション用) |
| `vm.swappiness` | `180` | 無名ページの圧縮スワップアウトを促す |
| `vm.watermark_scale_factor` | `125` | ページ回収の開始水準を引き上げる (NixOS 既定値 `10` は回収開始が遅く，突発的な確保で OOM になる) |
| `vm.watermark_boost_factor` | `0` | ウォーターマーク急上昇に伴う不要な I/O スラッシングを抑止する |
| `vm.page-cluster` | `0` | zram 向けに単一ページ単位の読み書きを強制する |

### 1.9 スリープ・電源の注意

- S3 (Deep Sleep) への固定はカーネルパラメータ (`mem_sleep_default=deep` 等) ではなく，BIOS の `Config -> Power -> Sleep State` を Linux (S3) に設定して ACPI レベルで行う．`boot.kernelParams` には定義しない．
- Bluetooth デバイス接続状態でサスペンドすると即座に復帰する現象が確認されているため，サスペンド前に接続機器を切断する．
- AC 給電時のディスプレイ開閉は `HandleLidSwitchExternalPower = "lock"` で画面ロックのみにとどめ，外部モニタ運用やビルドの中断を防ぐ ([hosts/x1c7/default.nix](../../hosts/x1c7/default.nix))．
- XanMod カーネルは既定で governor `performance` でビルドされる．`intel_pstate` アクティブモード下で governor を `performance` にすると EPP が 0 に固定され，書き換えが `EBUSY` で拒否されてアイドル時にクロックが下がらなくなる．AC・バッテリー双方で `powersave` を強制し，EPP (`balance_performance` / `balance_power`) の自律動作に委ねる ([hosts/x1c7/services/power.nix](../../hosts/x1c7/services/power.nix))．

---

## 2. BrokenPC (HP Victus 16)

### 2.1 dGPU 3D 障害と CUDA 生存

RTX 3050 Ti Mobile の 3D レンダリングは物理破損している．高負荷 3D レンダリングで OpenGL は `libnvidia-glcore.so` 内の `SIGSEGV`，Vulkan は GPU ハング (画面フリーズとドライバのリセットタイムアウト) を起こす．`glmark2` は完走し，VRAM の 90% 以上を確保するメモリストレステストも通過するため，破損は 3D パイプラインとテクスチャアップロード回路に限られる．行列積 (GEMM) と Tensor コアは正常である．

この特性から，描画はすべて AMD Radeon 680M iGPU へ寄せる (`my.services.desktop.gaming.nvidiaOffload.enable = false` を維持)．dGPU は CUDA 推論専用とし，[hosts/BrokenPC/default.nix](../../hosts/BrokenPC/default.nix) で `cudaCapabilities = [ "8.6" ]` を指定する．[hosts/BrokenPC/services/llama.nix](../../hosts/BrokenPC/services/llama.nix) の `llama-server` が CUDA オフロードで使用する．アイドル時はオープンカーネルモジュールと RTD3 (`powerManagement.finegrained = true`) で dGPU の電源を遮断し，推論リクエスト途絶から 300 秒 (`sleepIdleSeconds`) でモデルを解放して `suspended` 状態へ戻す．チューニングの実測値は [ローカル LLM MoE 推論](../research/local-llm-moe-inference.md) を参照する．

モデルプリセット (`presets`) で `ngl` や `ncmoe` を手動指定すると `llama-server` の `--fit` フラグが無効化される．設定値を空集合 `{}` にすると INI からキーが省略され，4 GiB の VRAM 枠に収まるようレイヤ数，コンテキスト長，MoE エキスパート数の自動配分が働く．小型 MoE はこの自動配分に委ね，3B/4B は全層 (`ngl = 99`)，9B は先頭 12 層のみ GPU へ置く．

### 2.2 描画の iGPU 固定 (WLR_DRM_DEVICES)

Niri のプライマリ DRM デバイスを AMD iGPU へ固定するため，`WLR_DRM_DEVICES` に `/dev/dri/by-path/pci-0000:07:00.0-card` (AMD iGPU) と `/dev/dri/by-path/pci-0000:01:00.0-card` (NVIDIA dGPU) を PCI バスアドレスの by-path シンボリックリンクで指定する．`card0` / `card1` の番号はカーネルのモジュール初期化順序でブートごとに入れ替わるため，動的デバイス名では AMD iGPU がプライマリレンダラに選ばれる保証がない．

環境変数は `niri.service` のユーザーユニットドロップインで渡す．NixOS システムモジュール側で `systemd.user.services.niri` を定義すると niri パッケージ提供の既定 Unit が丸ごと上書きされ `ExecStart` 行が欠落する．`/etc/systemd/user` は Nix store へのシンボリックリンクであり `environment.etc` での追記もできないため，[hosts/BrokenPC/default.nix](../../hosts/BrokenPC/default.nix) 内の Home Manager 設定経由で `xdg.configFile."systemd/user/niri.service.d/wlr-drm-devices.conf"` を配置する．

### 2.3 nvidia-smi による dGPU 復帰

`nvidia-smi` の実行はドライバ経由で dGPU を D0 (稼働状態) へ復帰させる．アイドル状態の確認には sysfs を参照する．

```bash
# suspended であれば電源遮断中
cat /sys/bus/pci/devices/0000:01:00.0/power/runtime_status
# サスペンド状態の累積時間 (ミリ秒)
cat /sys/bus/pci/devices/0000:01:00.0/power/runtime_suspended_time
```

### 2.4 タッチパッド凍結と EC ハードリセット

Synaptics タッチパッド (`SYNA32CD:00`) は AMD DesignWare I2C バス (`AMDI0010:03`) 上にあり，コントローラが runtime autosuspend へ入ると凍結する．udev ルールで `power/control` を `on` に固定し，`powerManagement.resumeCommands` で復帰時にリセットする．稼働中の復旧は `ysh scripts/hardware/restart-touchpad.ysh` を実行する．

電源投入後に黒画面とファン全回転のまま固まる場合は，マザーボード (`8A22`) の EC ステートハングである．AC 充電器を外し，電源ボタンを 20〜30 秒押し続けて EC をハードリセットする．

---

## 3. torii-chan (Orange Pi Zero3)

### 3.1 USB HDD ルートの安定化

USB 接続の 2.5 インチ SATA HDD をルートドライブとして使う ([hosts/torii-chan/fs-hdd.nix](../../hosts/torii-chan/fs-hdd.nix))．JMicron JMS583 USB-SATA ブリッジ (`152d:0583`) は UAS 動作時にタイムアウトや I/O エラーを起こすため，`usb-storage.quirks=152d:0583:u` で UAS を無効化し USB Mass Storage ドライバで駆動する．

USB デバイスはバスのリセットとスピンアップに時間を要するため，`rootdelay=10` で initrd 内のマウントタイムアウトを回避する．

SD カードをルートに使わない理由はフラッシュの書き込み耐性である．24 時間稼働のゲートウェイ用途でログと Nix store 更新を SD に書き込むと早期摩耗死する．本番構成 `torii-chan-hdd` は `/boot` のみ SD (`NIXOS_SD`)，ルートは HDD (`NIXOS_HDD`) へ分離する．SD 単体構成 `torii-chan-sd` は [fs-sd.nix](../../hosts/torii-chan/fs-sd.nix) を使う．

### 3.2 HDD の APM と SMART 監視

WD Scorpio Blue 等の 2.5 インチ HDD は APM 既定値でアイドル数十秒ごとにヘッドを退避し，`Load_Cycle_Count` が急増して短寿命化する．`hdd-apm` サービスが起動時に `hdparm -B 255` を実行して退避を抑止する．

`services.smartd.autodetect` は無効化し，監視対象を `-d sat` で明示する．USB ブリッジ越しの自動プローブは異常動作を起こすためである．

```bash
sudo hdparm -I /dev/disk/by-label/NIXOS_HDD | grep -i "Advanced power management"
```

### 3.3 Allwinner カーネルのサンドボックス制約

Allwinner H618 向けカーネルは `user_namespaces` と `seccomp BPF` のサポートが不完全で，Nix の標準ビルドがサンドボックス環境の作成やシステムコールフィルタでエラーになる．[nixos/profiles/sbc/default.nix](../../nixos/profiles/sbc/default.nix) は `sandbox = false`, `filter-syscalls = false` を設定し，リモートデプロイ時にも `--option sandbox false --option filter-syscalls false` の付与が必須である．

1 GB 物理 RAM では Nix 評価や並列タスクで OOM Killer が発動しやすいため，4 GB のスワップファイルを確保し `vm.swappiness = 10` でディスクスワップへの書き出しを遅延させる．低速ストレージへの過剰なスワップ I/O はシステム全体をスラッシングさせる．大規模評価とビルドは作業機からのリモートビルドに寄せる ([トラブルシューティング](../troubleshooting.md) の OOM 項を参照)．

### 3.4 RTC なしによる時刻ズレ

本機にハードウェア RTC はなく，停電等の異常終了後に再起動するとシステムクロックが過去へ巻き戻る．`chrony` の NTP 同期完了前に `nebula@nebula0.service` が起動すると，ノード証明書の有効期間との不整合で `nebula certificate for this host is expired` が出て Nebula が起動に失敗する．`after = [ "time-sync.target" ]` を設定済みだが，WAN へ到達できない場合や待機タイムアウト時はズレたまま起動する．復旧手順は [docs/troubleshooting.md](../troubleshooting.md) の RTC 項を参照する．

---

## 4. shosoin-tan / sando-kun (レガシー BIOS, ZFS)

### 4.1 MBR ブートと by-id 指定

両機は第 1 世代 Intel Core 世代のマザーボードで UEFI ブートに非対応であるため，Legacy BIOS (MBR パーティションテーブル) で起動する ([hosts/shosoin-tan/default.nix](../../hosts/shosoin-tan/default.nix), [hosts/sando-kun/default.nix](../../hosts/sando-kun/default.nix))．`efiSupport = false` で ESP への配置を無効化し，ディスク先頭 512 バイト (MBR ブートセクタ) へ GRUB ステージ 1 を直接書き込む．

`boot.loader.grub.device` は `/dev/sda` 等の動的デバイス名でなく，シリアル番号を含む `/dev/disk/by-id/...` を指定する．SATA ケーブルの挿し替えや複数ディスクの認識順序変動で，ブートセクタの書き込み先を誤認して起動不能になることを防止するためである．

### 4.2 ZFS の hostId と forceImportRoot

NixOS で ZFS を有効化する場合，意図しないホストによるプールの多重インポートとデータ破壊を防ぐため，32 ビット 16 進数の `networking.hostId` が必須である (未定義は評価時にアサーションエラー)．ZFS プールを運用するのは `shosoin-tan` (`8425e349`) のみで，[hosts/shosoin-tan/hardware.nix](../../hosts/shosoin-tan/hardware.nix) が `boot.zfs.extraPools = [ "tank-1tb" ]` で起動時にインポートする．

`boot.zfs.forceImportRoot = false` は [nixos/base/default.nix](../../nixos/base/default.nix) で全ホスト共通に明示する．NixOS 26.11 以降の既定値変更に備えた明示であり，他ホストへの誤アタッチやダーティな状態での破壊的インポートを防止する．レスキュー時にプールを手動インポートした場合は，再起動前に `zpool export` が必要である ([docs/troubleshooting.md](../troubleshooting.md) の Live USB レスキュー項を参照)．

---

## 5. 周辺機器・ツール

### 5.1 Brother DCP-750CN の印刷

CUPS キューとドライバは [nixos/services/printing/default.nix](../../nixos/services/printing/default.nix)，パッケージは [pkgs/by-name/cu/cups-brother-dcp750cn/package.nix](../../pkgs/by-name/cu/cups-brother-dcp750cn/package.nix) で定義する．

Brother のドライバは設定ファイル `brdcp750cnrc` を `/usr/local/Brother` 配下に置く設計だが，NixOS ではこのパスが書き込み不能である．そのため rc ファイルは A4 へパッチした上で store に配置し，永続オプションの既定値は読み取り専用で運用する．ジョブごとのオプション (用紙サイズ，媒体，カラー，品質) は `brprintconf_dcp750cn` のシムが rc のジョブごと一時コピー (`BR_JOB_INF`) へ書き込むことで機能する．N-up 印刷は `psutils` (`psnup`) 経由である．

### 5.2 Brother スキャナー (brscan2)

SANE バックエンドは [nixos/services/scanning/default.nix](../../nixos/services/scanning/default.nix) と [pkgs/by-name/br/brscan2/package.nix](../../pkgs/by-name/br/brscan2/package.nix) で構成する．

Brother 純正の `brsaneconfig2 -a` はネットワークスキャナを `brsanenetdevice2.cfg` へ登録するが，書き込み先が読み取り専用の store パス配下であるため実行時登録はできない．`my.services.scanning.netDevices` がビルド時に `brsaneconfig2 -a` と同等の cfg を生成する．`model` は `Brsane2.ini` と `models2/*.ini` で解決し，不明なモデルはビルドを失敗させる．各デバイスは `ip` か `nodename` のどちらか一方を指定する．

USB 接続の DCP-750CN (`04f9:01be`) は，パッケージが同梱する udev ルールで `ENV{libsane_matched}` を付与する．systemd の `70-uaccess.rules` と NixOS の scanner ACL ルールがこの値を拾い，ログインユーザーへアクセス権を与える．

### 5.3 Neovim Julia LSP の sysimage

Home Manager は `LanguageServer.jl` を `~/.julia/environments/nvim-lspconfig` へ展開する ([home/desktop/dev-tools/neovim/default.nix](../../home/desktop/dev-tools/neovim/default.nix))．`julials` の初回起動は数十秒かかるため，sysimage をビルドして起動を短縮する．sysimage (`languageserver.so`) が存在すると `julials` は `--sysimage=<path>` を自動付与し，存在しない場合は通常起動へフォールバックする．

```bash
julia-lsp-build-sysimage
```

NixOS / Home Manager 環境外では手動で導入する．

```bash
julia --project=~/.julia/environments/nvim-lspconfig -e 'using Pkg; Pkg.add("LanguageServer"); Pkg.precompile()'
```

同モジュールは `u"..."` ジャクスタポジション記法に対応したパッチ済み `tree-sitter-julia` パーサも導入する．

---

## 関連ドキュメント

- [目次](../README.md): 全ドキュメントの索引
- [トラブルシューティング](../troubleshooting.md): 症状から復旧コマンドへの参照
- [ローカル LLM MoE 推論](../research/local-llm-moe-inference.md): BrokenPC の CUDA 推論ベンチマークとチューニング
