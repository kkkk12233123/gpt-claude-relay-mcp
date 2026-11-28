# gpt-claude-relay-mcp

Claude Code から OpenAI の **Codex CLI** を MCP 経由で操作するためのリレーサーバー **codex-relay** と、
それを使った 2 つのスキルのセットです。

| スキル | モード | こんなときに |
| --- | --- | --- |
| `/codex-discuss` | **対等議論モード** — Claude と Codex が同じ立場で意見を出し合う | 設計を考える、技術選定、バグの原因調査・デバッグ、レビューのセカンドオピニオン |
| `/codex-delegate` | **Claude 主導モード** — Claude が指示書を書き、Codex が実装し、Claude が検収して修正を指示する。これを基準を満たすまで繰り返す | 機能追加、バグ修正、リファクタリング、テスト追加 |

**API キーは使いません。** Codex は ChatGPT アカウントでのログイン、Claude Code は Claude のサブスクリプションで動くので、従量課金は発生しません（各プランの利用枠の範囲で使えます）。

---

## なぜこの構成か

Claude は、人間の文章の指示から行間を読んで自律的に動くのが得意です。Codex は、明確に書かれた指示を正確に実装するのが得意です。
そこで `/codex-delegate` では次のように役割を分けています。

1. **Claude** がユーザーの依頼を読み解き、暗黙の要件まで含めた指示書と検収基準を作る
2. **Codex** が実装する
3. **Claude** が差分を読み、テストを自分で実行して検収する（Codex の自己申告は信じない）
4. 問題があれば、Claude が具体的な修正指示を出す → 3 に戻る
5. 終わったら振り返り、学びを `.codex-relay/lessons.md` に残して次回の指示書に生かす（**自己改善**）

`/codex-discuss` では上下関係を作らず、2 つのモデルにそれぞれ独立に考えさせてから突き合わせます。お互いの意見に引きずられないようにするためです。

## 仕組み

```mermaid
flowchart LR
    U[あなた] -->|/codex-discuss<br>/codex-delegate| C[Claude Code]
    C -->|MCP stdio| R[codex-relay<br>server/codex-relay.mjs]
    R -->|codex exec --json<br>プロンプトは stdin| X[Codex CLI]
    X -->|ChatGPT ログイン| O[(OpenAI)]
    X -->|読む・コマンド実行・編集| P[(プロジェクト)]
    C -->|git diff / テストで検収| P
```

- codex-relay は**依存パッケージのない** Node.js 製 MCP サーバーです（ファイルは 1 つ）。
- Codex CLI の非対話モード `codex exec --json` を起動し、イベントの流れ（JSONL）を読み取って、最終回答・変更ファイル・実行コマンド・トークン使用量を Claude に返します。
- 会話の継続には `codex exec resume <thread_id>` を使います。Codex は前のターンで読んだもの、実行したもの、変更したものを覚えたまま続きを作業します。

> **`codex mcp-server` を使わない理由**: 古い Codex CLI には `codex mcp-server` というサブコマンドがありましたが、新しいバージョン（少なくとも 0.172.0）では削除されています。そのため、安定して提供されている `codex exec` を使っています。

## 必要なもの

| もの | 確認したバージョン | 備考 |
| --- | --- | --- |
| Node.js | v24.15.0 | 18 以上 |
| [Codex CLI](https://github.com/openai/codex) | 0.172.0 | `npm install -g @openai/codex` |
| ChatGPT のプラン | — | Codex が使えるプラン（Plus / Pro / Business など） |
| [Claude Code](https://claude.com/claude-code) | 2.1.312 | Claude のサブスクリプションでログイン |
| git | — | `/codex-delegate` で差分を検収するため |

## インストール

### 1. Codex CLI を入れて ChatGPT でログインする

```powershell
npm install -g @openai/codex
```

```powershell
codex login
```

ブラウザが開くので、**ChatGPT アカウントで**サインインします（API キーは選ばないでください）。確認するには:

```powershell
codex login status
```

`Logged in using ChatGPT` と出れば OK です。

### 2. codex-relay とスキルをインストールする

**Windows（PowerShell）:**

```powershell
.\scripts\install.ps1
```

「スクリプトの実行が無効になっている」と表示された場合は、次のように実行します。

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

このスクリプトは次のことを行います（何度実行しても大丈夫です。再実行すると最新版に更新されます）:

1. `server/codex-relay.mjs` を `~/.claude/codex-relay/` にコピーする（リポジトリの場所を移動・削除しても動くように）
2. `claude mcp add --scope user codex-relay -- node ~/.claude/codex-relay/codex-relay.mjs` で、どのプロジェクトからでも使える MCP サーバーとして登録する
3. `skills/codex-discuss` と `skills/codex-delegate` を `~/.claude/skills/` にコピーする

**macOS / Linux:**

```bash
mkdir -p ~/.claude/codex-relay ~/.claude/skills
cp server/codex-relay.mjs ~/.claude/codex-relay/
cp -R skills/codex-discuss skills/codex-delegate ~/.claude/skills/
claude mcp add --scope user codex-relay -- node ~/.claude/codex-relay/codex-relay.mjs
```

### 3. 確認する

Claude Code を再起動（または新しいセッションを開始）してから:

```powershell
claude mcp get codex-relay
```

Claude Code の中で「codex_status で Codex の状態を確認して」と頼むと、Codex のバージョンとログイン方法が表示されます。

## 使い方

### 対等議論モード: `/codex-discuss`

```
/codex-discuss 通知機能をポーリングと WebSocket のどちらで作るべきか
/codex-discuss tests/order.test.ts が CI でだけ不定期に落ちる原因
/codex-discuss この PR の設計に問題がないかレビューしたい
```

「Codex の意見も聞いて」「Codex と議論して」のように普通の言葉で頼んでも起動します。

流れ:

0. 最初に、Codex（GPT）の**現在のモデルと思考レベル**を伝える（例: `Codex（GPT）: モデル gpt-6.2-sol / 思考レベル xhigh で議論します`）
1. Claude が論点と判断基準を整理する
2. Claude と Codex が**それぞれ独立に**見解を出す（Claude は自分の意見を Codex に見せる前に書き出しておく）
3. 違いを突き合わせ、最大 3 ラウンド反論と検証を繰り返す（Codex は read-only で、コードを読んだり読み取り専用のコマンドを実行したりできる）
4. 使った Codex のモデルと思考レベル、結論、合意点、相違点（それぞれの根拠）、Claude の推奨、未検証の事項をまとめて報告する

議論中はファイルを変更しません。平行線のときは無理にまとめず、両論を示して判断をあなたに委ねます。

### Claude 主導モード: `/codex-delegate`

```
/codex-delegate 注文一覧画面に CSV エクスポートボタンを追加して
/codex-delegate src/utils/date.ts のタイムゾーンのバグを直して、テストも追加して
```

「Codex に実装させて」「Codex に任せて」と頼んでも起動します。

流れ:

1. Codex（GPT）の**現在のモデルと思考レベル**を伝え、`.codex-relay/lessons.md`（過去の学び）を読み、開始時点の git の状態を記録する
2. Claude が依頼の行間を読み、検収基準（チェックリスト）と指示書を作る
3. Codex が `workspace-write` サンドボックスで実装する
4. Claude が `git diff` を読み、テスト・lint・型チェックを自分で実行して、基準ごとに合否を判定する
5. blocker / major の指摘があれば、同じスレッドで具体的な修正を指示する → 4 に戻る（最大 5 ラウンド。同じ指摘が直らなければ伝え方を変える）
6. 振り返って、学びを `.codex-relay/lessons.md` に追記する
7. 使った Codex のモデルと思考レベルを含めて結果を報告する（**commit はしません**。commit はあなたが頼んだときだけ行います）

### Codex のモデルと思考レベル

どちらのスキルも、始めるときに Codex（GPT）の現在のモデルと思考レベル（reasoning effort）を伝え、最後の報告にも書きます。途中で変わったときは、その時点で伝えます。

- **表示される値の出どころ**: 各実行のあとに、Codex 自身のセッション記録（`~/.codex/sessions/**/rollout-*-<thread_id>.jsonl`）から、**そのターンで実際に使われた**モデルと思考レベルを読み取ります。実行前（`codex_status`）は `~/.codex/config.toml` の既定値を表示します。思考レベルが設定されていないときは、`~/.codex/models_cache.json` にあるモデルの既定値を「（モデル既定）」として表示します。
- **その場で変える**: 「思考レベル high で議論して」「モデル gpt-6.2-astra で実装させて」のように頼むと、Claude が `model` / `reasoning_effort` 引数で指定します。使える思考レベルは `codex_status` の `supported reasoning efforts` に表示されます。
- **既定値を変える**: `~/.codex/config.toml` の `model` と `model_reasoning_effort` を書き換えます（Codex アプリや CLI の設定と共通です）。

#### 自己改善の仕組み（`.codex-relay/lessons.md`）

`/codex-delegate` は、作業が終わるたびに「手戻りの原因になった指示の抜け」や「毎回指摘が必要だったこと」を、プロジェクトごとの `.codex-relay/lessons.md` に短く記録します。次回の委任ではこれを読んで指示書に反映するので、同じプロジェクトで使うほど最初の指示の精度が上がり、修正ラウンドが減っていきます。

```markdown
# Codex 委任の学び（codex-delegate が更新）
- テストは `npm test -- --run` で実行するよう指示する（watch モードのままだと終わらない）
- API ハンドラは src/handlers/ の既存パターン（zod で入力を検証）に合わせるよう明示する
```

このファイルを commit してチームで共有するか、`.gitignore` に入れるかは自由です。

## MCP ツールの仕様

サーバー名は `codex-relay` です。Claude Code からは `mcp__codex-relay__<ツール名>` として見えます。

### `codex` — 新しいスレッドを開始する

| 引数 | 型 | 既定値 | 説明 |
| --- | --- | --- | --- |
| `prompt` | string | （必須） | Codex への指示。Codex はこの会話を見られないので、自己完結した内容にする |
| `cwd` | string | Claude Code の起動ディレクトリ | 作業ディレクトリの絶対パス |
| `sandbox` | `read-only` \| `workspace-write` | `read-only` | `workspace-write` のときだけ cwd 内のファイルを編集できる |
| `model` | string | `~/.codex/config.toml` の設定 | 使うモデル |
| `reasoning_effort` | string | `~/.codex/config.toml` の設定 | `low` / `medium` / `high` / `xhigh` など |
| `network_access` | boolean | `false` | workspace-write のサンドボックス内でネットワークを許可する |
| `images` | string[] | — | 添付する画像の絶対パス（スクリーンショットなど） |
| `timeout_sec` | number | 1800 | この秒数で打ち切る（最大 14400）。途中までの結果と thread_id は返る |
| `skip_git_repo_check` | boolean | `false` | git リポジトリの外で workspace-write を許可する（read-only では常にスキップ） |

### `codex_reply` — 既存のスレッドを続ける

`thread_id`（必須）と `prompt`（必須）に加えて、`codex` と同じ引数を指定できます。省略した設定は、そのスレッドの前回の実行（cwd、sandbox、model など）を引き継ぎます。

> スレッドの設定はサーバーのメモリに保存されます。Claude Code を再起動したあとに古いスレッドを続けるときは、`cwd` と `sandbox` を明示してください。

### `codex_status` — セットアップを確認する

Codex CLI のバージョン、ログイン方法（ChatGPT かどうか）、現在の既定のモデルと思考レベル、そのモデルで使える思考レベル、リレーの設定を表示します。モデルは呼び出しません。

```
codex version: codex-cli 0.172.0
login: Logged in using ChatGPT
current default model: gpt-6.2-sol | reasoning effort (思考レベル): xhigh  [~/.codex/config.toml]
supported reasoning efforts for gpt-6.2-sol: low, medium, high, xhigh, max, ultra (モデル既定: low)
=> OK: ChatGPT ログインで動作します（API 従量課金なし）
```

### 返ってくる内容

Codex の最終回答のあとに、次のような付記が付きます。

```
---
[codex-relay]
status: completed
model: gpt-6.2-sol | reasoning effort (思考レベル): xhigh  [Codex のセッション記録]
thread_id: 01a221e3-c0fb-7cc1-81d8-00029237fb7c  (codex_reply で続けられます)
sandbox: workspace-write | cwd: C:\path\to\repo | 16.0s
files changed in this run (git status before/after, 1): ?? hello.txt
commands run by Codex (2):
  ok  Get-ChildItem -Force -Name; git status --short
  ok  Set-Content -LiteralPath hello.txt -Value 'hello from codex'
tokens: in 88173 (cached 73856) / out 202 (reasoning 0) — ChatGPT plan usage, not API billing
log: C:\Users\you\AppData\Local\Temp\codex-relay\2026-11-28T11-21-43-717Z-new-e1dshl.jsonl
```

- `model` 行は、そのターンで実際に使われたモデルと思考レベルです（Codex のセッション記録から読み取ります）。
- `files changed in this run` は、実行の前後で `git status` と各ファイルの更新日時・サイズを比べて求めています。Codex がパッチではなくシェルのコマンドでファイルを書き換えても検出できます。
- `log` には Codex のイベントの生ログ（JSONL）が保存されます。うまくいかなかったときの調査に使えます。

## 安全のための仕組み

- **API キーを使わない**: 子プロセスの環境変数から `OPENAI_API_KEY` と `CODEX_API_KEY` を取り除きます。さらに、Codex CLI が API キーでログインしている場合は実行を拒否します（従量課金を防ぐため）。
- **サンドボックスは 2 段階だけ**: `read-only` と `workspace-write` だけを受け付けます。`danger-full-access` やサンドボックスなしは指定できません。
- **書き込みの排他制御**: 同じディレクトリで workspace-write のジョブを同時に 2 つ走らせることはできません。
- **長時間の実行に対応**: Claude Code の MCP には、30 分応答がないと打ち切るアイドルタイムアウトがあります。codex-relay は 60 秒ごとに進捗通知を送るので、長い作業でも途中で切れません（進捗通知を受け取れないクライアントでは、29 分で自分から打ち切って途中結果と thread_id を返します）。
- **キャンセル**: Claude Code 側でツール呼び出しを中断すると、Codex のプロセスツリーごと停止します。

## 設定（環境変数）

MCP サーバーを登録するときに `-e` で指定します。

```powershell
claude mcp add --scope user codex-relay -e CODEX_RELAY_TIMEOUT_SEC=3600 -- node "$env:USERPROFILE\.claude\codex-relay\codex-relay.mjs"
```

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `CODEX_RELAY_TIMEOUT_SEC` | `1800` | `timeout_sec` を省略したときの打ち切り秒数 |
| `CODEX_RELAY_CODEX_BIN` | 自動検出 | Codex CLI の場所（`codex.js` か実行ファイル） |
| `CODEX_RELAY_LOG_DIR` | `<一時フォルダ>/codex-relay` | イベントログの保存先 |
| `CODEX_RELAY_ALLOW_API_KEY` | （未設定） | `1` にすると API キーでのログインを許可する（**従量課金されます**。通常は使わない） |

## 許可の確認を減らす

スキルの実行中は、`allowed-tools` によって codex-relay のツールと読み取り系の git コマンドがあらかじめ許可されます。スキルを使わずに直接呼ぶときも確認を省きたい場合は、`~/.claude/settings.json` に次を追加します。

```json
{
  "permissions": {
    "allow": ["mcp__codex-relay"]
  }
}
```

## トラブルシューティング

| 症状 | 対処 |
| --- | --- |
| `Error loading configuration: ... unknown variant 'default', expected 'fast' or 'flex'` | Codex CLI が古く、Codex デスクトップアプリが書いた新しい設定を読めていません。`npm install -g @openai/codex@latest` で更新してください |
| `codex mcp-server` が見つからない | 新しい Codex CLI では削除されています。このリポジトリの codex-relay を使ってください |
| 「ChatGPT でログインしていません」「API キーでログインしています」 | `codex logout` → `codex login` で ChatGPT アカウントにログインし直してください |
| `Not inside a trusted directory` / git リポジトリではない | workspace-write は git リポジトリの中で使ってください。どうしても外で使う場合は `skip_git_repo_check: true` |
| `status: TIMEOUT` | 同じ `thread_id` で `codex_reply`（「続けてください」）。大きなタスクは分割するか、`timeout_sec` を延ばしてください |
| `codex warnings: ... is ignored` | `~/.codex/config.toml` に、今の CLI が知らない設定があるという警告です。動作には影響しません（サーバーの起動中に 1 回だけ表示されます） |
| スキルが出てこない | Claude Code を再起動し、`~/.claude/skills/codex-discuss/SKILL.md` があるか確認してください |
| ツールが見えない | `claude mcp list` で `codex-relay` が `Connected` になっているか確認してください |

## アンインストール

```powershell
.\scripts\install.ps1 -Uninstall
```

macOS / Linux では `claude mcp remove codex-relay --scope user` を実行し、`~/.claude/codex-relay` と `~/.claude/skills/codex-*` を削除してください。

## 開発

```powershell
npm test
```

プロトコルの確認（initialize、tools/list、入力の検証、`codex_status`）をします。モデルは呼び出しません。

```powershell
npm run test:live
```

実際に Codex を呼んで確認します（ChatGPT プランの利用枠を少し使います）。確認する内容: read-only での実行、スレッドの継続、一時リポジトリへの書き込み、設定の引き継ぎ、read-only では書き込めないこと、スレッド再開時に権限を上げ下げできること、git による変更の検出、実際に使われたモデルと思考レベルの表示、進捗通知。

### ディレクトリ構成

```
.
├── server/codex-relay.mjs        # MCP サーバー本体（依存なし）
├── skills/
│   ├── codex-discuss/SKILL.md    # 対等議論モード
│   └── codex-delegate/SKILL.md   # Claude 主導モード
├── scripts/install.ps1           # Windows 用インストーラー
├── test/smoke.mjs                # スモークテスト
└── package.json
```
