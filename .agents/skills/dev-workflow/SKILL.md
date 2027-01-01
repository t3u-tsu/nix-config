---
name: dev-workflow
description: このリポジトリで設定変更を適用するときの手順．変更作業を開始するとき使用する．
---

# 変更・適用手順

1. ブランチ作成とワークツリーの運用:
   - 単一パッケージ追加や [flake.lock](../../../flake.lock) / `nvfetcher` 更新などの軽微な変更のみ `main` に直接コミット・push してよい ([AGENTS.md](../../../AGENTS.md) の基本ルール参照)．
   - トピックブランチ ([.convco](../../../.convco) の型に合わせた `feat/`・`fix/`・`revert/`・`docs/`・`style/`・`refactor/`・`perf/`・`test/`・`build/`・`ci/`・`chore/`)を切る変更作業は，メインツリー (`~/nix-config`)との競合を防ぐため，すべて専用の一時ワークツリー (`.worktrees/<topic-name>/main`)の作成を必須とする．メインツリー上での `git checkout -b` は行わない (ブランチ作成前の読み取り専用調査のみメインツリー上で実行可)．以降の Step 2〜7 の作業は作成した一時ワークツリー内で実行する．
   ```bash
   git fetch origin main
   git worktree add -b feat/topic-name .worktrees/topic-name/main origin/main
   ln -sf ~/nix-config/.pre-commit-config.yaml .worktrees/topic-name/main/.pre-commit-config.yaml
   cd .worktrees/topic-name/main
   ```

2. 実装・執筆とワーカー委譲:
   - Nix ファイル，スクリプト，ドキュメントの作成・編集，および事前の原因調査や設計検討では，ユーザーの明示指示を待たずに外部ワーカー ([.agents/skills/coding-worker/scripts/run.ysh](../coding-worker/scripts/run.ysh) による `pi`, `dsh`)と内蔵サブエージェント (`invoke_subagent`)を同列に扱い，積極的にタスクを委譲・並列化する (`coding-worker` スキルおよび `dispatching-parallel-agents` スキル参照)．
   - Gemini 以外のモデルの特性を組み合わせるため，1 ファイル数行の軽微な修正を除き，複数ファイルの変更やまとまった実装・執筆は対象ファイルを排他指定 (`Exclusive Target Files`)してワーカーへディスパッチする．
   - ドキュメントの新規作成・編集は `documentation-guide` スキルに従い，秘密情報は `just secret edit` で編集する ([docs/operations/secrets.md](../../../docs/operations/secrets.md))．

3. 検証:

   検証コマンド (`pre-commit`, `nix flake check`, `nix build`)は，実行コストとフィードバック速度のトレードオフを考慮して柔軟に使い分ける．

   | 検証コマンド | 実行タイミング / コスト | 特性と検証範囲 |
   | :--- | :--- | :--- |
   | `pre-commit` | コミット時 / 低 (数秒) | ファイル単体の静的構文，フォーマット，リント，句読点の検証 |
   | `nix flake check` | 評価時 / 中〜高 (数分) | 全ホスト・全成果物の評価 (横に広い)．コンパイルは行わず，構文・型・未定義オプションのミスを早期検知 |
   | `nix build` (事前ビルド) | ビルド時 / 状況依存 (数秒〜数十分) | 特定ホストの実バイナリ構築 (縦に深い)．switch 時のビルド成否が不透明な場合に，ビルド失敗による特権認証のやり直しを防ぐ検証手段 |

   **判断の思考原則**:
   1. ドキュメント (`docs/`, `*.md`)，コメント，スタンドアロンスクリプト等，Nix の Derivation 評価に影響しない変更は，`nix build` も `flake check` も実行しない (コミット時の軽量な pre-commit のみで十分)．
   2. カーネルや巨大なパッケージのコンパイルなど重いビルドが予想される場合は，タイポや構文エラーによる時間の無駄を防ぐため，先に `nix flake check` で構文・型・オプションのミスがないことを素早く確認してから重いビルドに移る．
   3. 既に `nix build` が成功した場合，そのホストの構文・評価・実依存の整合性は実証されているため，ローカルでの重い `nix flake check` を省いて CI に委ねる．手元ホストへの反映が不要で共通基盤 ([flake.nix](../../../flake.nix) や `lib/`)の変更による全ホストの健全性を手元で確かめたい場合のみ `nix flake check` で全体を薄く広く検証する．
   4. `nix build` による事前ビルドは，カーネル，システム基幹モジュール，ソースコンパイルを伴う巨大パッケージ追加，または大規模リファクタリングなど，ビルド成否が不透明で「認証後にビルドエラーとなって特権認証を無駄にやり直すリスクが高い場合」にのみ実施する．シェル設定，Home Manager の dotfiles，既存キャッシュ済みパッケージの追加・調整など，`nix eval` で評価通過が確認できている軽微な変更では事前ビルドを省略し，直接 `switch` へ進む (無駄な待機時間の防止)．
   5. ビルドやチェックがバックグラウンドで実行されている最中にミスを発見してコードを再修正した場合，既存のタスクをキャンセルしてから新しいビルドやチェックを開始する (重複実行の禁止)．

   **実行コマンド**:
   ```bash
   # 全ホストの評価・エラーの早期検知 (pre-commit は just qa lint でも可)
   nix flake check

   # 設定がビルドできることを確認する場合 (事前ビルド)
   nix build .#nixosConfigurations.<hostname>.config.system.build.toplevel --no-link
   ```

   **リンター・チェックツール一覧**:
   | ツール / 検証項目 | 検証内容・ルール |
   | :--- | :--- |
   | `git add -N` / `-A` | Flake 評価対象として未追跡ファイルを事前にステージング |
   | `treefmt` | ファイル単位でフォーマット検証・整形 (`treefmt <file>`) |
   | `statix` | 同一トップレベルキーの集約定義，空引数の `_:` 指定 |
   | `ysh-check` / `shellcheck` | `*.ysh` は `ysh -n`，`*.sh` は `shellcheck -x` で検証 |
   | `ja-punctuation` | Markdown (`.md`) の日本語句読点を `，．` に自動補正 |
   | `docs-check` | Markdown の全角括弧，禁止ワード，擬似見出し (`- **見出し**: 本文`)，相対リンク，見出しアンカーを検証 |
   | `no-em-dash` | ソースコードの em dash (U+2014) を検出 |
   | `convco` | コミットメッセージの Conventional Commits 準拠を検証 |
   | `end-of-file-fixer` / `trim-trailing-whitespace` | ファイル末尾改行と末尾空白の整形 (強制改行は `<br>` を使用) |

4. レビューと改善:
   非自明な変更 (Nix モジュール・スクリプト・Worker・Terraform・ドキュメント) では，実機適用・PR マージへ進む前に (重いビルドや `nix flake check` の前段でも実施可)，内蔵サブエージェント (`invoke_subagent`) と外部ワーカー ([.agents/skills/coding-worker/scripts/run.ysh](../coding-worker/scripts/run.ysh) の `--read-only` モード，`worker=pi` 専用) の双方に同一スコープの静的レビューを並列実行する (`coding-worker` スキル参照)．
   - 技術的検証では，NixOS イディオムや構文・オプション設定の妥当性，コマンド・サービス名・systemd サンドボックスの整合，潜在的不具合やエッジケース，復旧手順の抜け漏れを確認する．
   - 自然言語・ドキュメント・コメント品質では，執筆方針 (`documentation-guide` スキル)，文体，他ドキュメントとの整合性，相互参照，コード内コメント (`hush` 規約) を確認する．
   - Blocker / Medium の指摘が残る間は作業ワークツリー内で修正し，双方から LGTM (Blocker / Medium 0 件) が出るまで再レビューを繰り返す．

5. 設定の適用 (マージ前実機検証):
   トピックブランチの push や PR 作成は先行して構わないが，**`main` へのマージは必ず手元の実機で `switch` (または `test`) を実行し，ユーザーが動作確認を行ってから承認・実行する**．壊れた設定や想定外の挙動を `main` に混入させないための鉄則とする．ワークツリーで作業中の場合は `--flake .worktrees/<topic-name>/main#<hostname>` を指定して適用する．

   [justfile](../../../justfile) の `just switch` / `just test` / `just system boot` / `just diff` は内部で `nh os` を呼び，同等の操作を行う (`just --list system` で一覧)．承認が必要な点は `nixos-rebuild switch` と同じである．
   デスクトップ環境 (Polkit エージェント稼働ホスト)では，事前承認を得たうえでエージェントが `pkexec` 経由で実行できる:
   ```bash
   pkexec --keep-cwd nixos-rebuild dry-activate --flake .worktrees/<topic-name>/main#<hostname>
   pkexec --keep-cwd nixos-rebuild switch --flake .worktrees/<topic-name>/main#<hostname>
   ```
   **実行前の事前告知ルール**:
   エージェントが `pkexec` を伴うコマンドツールを発行した瞬間に，ユーザーのデスクトップ上に Polkit の GUI 認証ダイアログが即時ポップアップする．そのため，ツール実行中・実行後の事後報告ではなく，**必ずコマンド実行直前のメッセージで「これから pkexec を実行します (認証ダイアログが表示されます)」と明示告知を行ってからツールを呼び出すこと**．ユーザーは実行コマンドを確認し，指紋認証やパスワード入力で承認する．

   **ビルドと適用の順序 (並行実行の禁止)**:
   事前ビルド (`nix build`) を行う場合は，`switch` と**並行実行しない** (リソース競合やストアロック防止)．事前ビルドは switch 時のビルド成否が不透明な場合に，ビルド失敗による特権認証のやり直しを防ぐための任意の手順である．ユーザーが手元ですぐに適用できる場合やビルド成否に確信がある場合は，事前ビルドを省略して直接 `switch` を実行して構わない．事前ビルドを実施した場合は，必ず完了を待ってから `switch` を実行する．

   ヘッドレス環境 (`torii-chan-sbc` など)・SSH 経由・Polkit が利用できない場合のフォールバックでは，従来どおりユーザー自身が実行する:
   ```bash
   sudo nixos-rebuild dry-activate --flake .#<hostname>
   sudo nixos-rebuild switch --flake .#<hostname>
   ```
   `torii-chan-sbc` へのリモートデプロイ (ユーザー実行):
   ```bash
   just deploy switch torii-chan-sbc-hdd
   ```

   ワークツリーから `just gcp deploy-image` を実行する場合は，事前にメインツリーの OpenTofu 初期化済みファイル・設定を配置し，成否にかかわらず完了後に必ず削除する (`.terraform` はシンボリックリンクにすると Git の untracked 誤判定を招くためコピーし，`terraform.tfvars` は `deploy-image.ysh` による `boot_image` 書き戻しをメインツリーへ反映させるためシンボリックリンクとする):
   ```bash
   rm -rf terraform/.terraform
   cp -a ~/nix-config/terraform/.terraform terraform/
   ln -sf ~/nix-config/terraform/backend.hcl terraform/backend.hcl
   ln -sf ~/nix-config/terraform/terraform.tfvars terraform/terraform.tfvars
   just gcp deploy-image
   rm -rf terraform/.terraform terraform/backend.hcl terraform/terraform.tfvars
   ```
   `just gcp deploy-image` 内部の `tofu apply` が表示する実行計画を確認してから対話承認する (エージェントがバックグラウンド実行する場合は入力待ちをポーリングしない)．

6. コミットとプッシュ (メッセージは英語，Conventional Commits 準拠):
   ```bash
   git add -A
   git commit -m "feat: topic description"
   git push origin feat/topic-name
   ```
   `main` 直 push は `git push origin main`．

7. PR の作成とマージ (`gh`):
   ユーザー承認のもと実行する．マージは GitHub PR を作成してリモート上で行う (ローカルマージメッセージは `convco` フックで拒否されるため)．説明文は一時ファイルを作成し `--body-file` で渡す (`--body` はシェル置換で本文が壊れるため使用禁止)．

   **`main` マージ前の必須要件 (実機確認)**:
   PR 作成やトピックブランチの push は先行して行ってよいが，`main` へのマージ (`gh pr merge`) は**必ず手元実機での `switch` 適用とユーザーによる動作確認が完了した後にのみ実行する**．誤った設定や未検証の差分を `main` に混入させないため，この順序を厳守する．

   **CI (`gh pr checks`)の待機判断**:
   - ローカルで `flake check` や事前ビルドが通っている場合は，リモート CI の完了を待たずにユーザー承認のもと即座にマージ (`gh pr merge --merge --delete-branch`)する．
   - ローカル検証をスキップして CI に委譲した場合は，`gh pr checks` (または `--watch`)で CI のパスを確認してからマージする．

   ```bash
   cat > /tmp/pr-body.md <<'EOF'
   feat: topic description
   ...
   EOF
   gh pr create --title "feat: topic description" --body-file /tmp/pr-body.md
   # ローカル検証済みなら checks を待たずにマージ，CI に委譲した場合のみ完了を確認
   gh pr merge --merge --delete-branch
   ```

   リンクされた一時ワークツリーから `gh pr merge --delete-branch` を実行すると，ブランチチェックアウト中につきローカルブランチ削除の警告が出ることがある．マージ自体は成功しているため，後始末の `git branch -D ... || true` で削除する．

   **メインツリーの同期と後始末**:
   メインツリーへ戻り，用済みの一時ワークツリーを削除した後，空になったタスクディレクトリを削除する:
   ```bash
   cd ~/nix-config
   git worktree remove --force .worktrees/topic-name/main 2>/dev/null || true
   git branch -D feat/topic-name 2>/dev/null || true
   rmdir .worktrees/topic-name 2>/dev/null || true
   ```

   メインツリーの `git status --porcelain` を確認し，状態に応じて手元を同期する:
   - メインツリーがクリーンな場合は `git pull origin main` でリモートのマージを同期する．
   - 未コミット変更がある場合は pull を控え，ユーザーへ手動同期を案内する (作業が一段落した際に `git pull` を促す)．
