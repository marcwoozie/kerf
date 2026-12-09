# kerf

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/kerf-logo-dark.svg">
    <img src="./assets/kerf-logo.svg" alt="kerf のロゴ" width="400">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/kerf"><img src="https://img.shields.io/npm/v/kerf?label=npm" alt="npm version"></a>
  <a href="https://github.com/marcwoozie/kerf/actions/workflows/ci.yml"><img src="https://github.com/marcwoozie/kerf/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22 以上">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="../README.md">English</a> |
  <a href="./README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="./assets/overview.png" alt="リポジトリの起動時トークンと、削れる量の大きい順に並んだ改善候補を表示している kerf" width="760">
</p>

kerf は、Claude Code がセッションの始めに読み込むものを扱うターミナル UI です。CLAUDE.md やルール、自動メモリ、入っているスキル・コマンド・サブエージェントの説明文が、それぞれ何トークンかを出し、削れるところを大きい順に並べ、その場で削れます。過去の会話も読むので、使っていないスキル、毎回言っている指示、作業のやり直しが多いサブエージェントまで分かります。

- 起動時のトークンを、ファイルごと、CLAUDE.md の見出しごと、スキルごとに見る（数字は Claude Code の `/context` の実測）
- 改善候補を、削れるトークンの大きい順に出す
- 1件ずつ直すか、判断のいらないものを `kerf --autofix` でまとめて直す
- CLAUDE.md の整理やエージェント定義の書き直しのように判断が要るものは、過去の会話を根拠に Claude Code に修正案を作らせる
- 書き込む前に必ず差分を確認でき、変更はすべてバックアップされて元に戻せる

## なぜ kerf か

起動時に読み込まれる分は毎ターン送られ、放っておくと増えていきます。Claude が間違えるたびに CLAUDE.md にルールを足し、スキルを1つ使いたくて入れたプラグインには20個のスキルがついてきて、一度しか使わなかった手順もメモリに残ったままになります。どれだけ膨らんだかは、自分で調べないと分かりません。

大半はプロンプトキャッシュから読まれるので、料金はそこまで問題になりません。困るのはコンテキストそのものです。ウィンドウが早く埋まるので会話が早めに要約されますし、守ってほしい指示が、どうでもいい指示に埋もれます。

手で削ろうとしても、何を消してよいかの判断材料がありません。CLAUDE.md のどの節を Claude が実際に使っているか、この1か月で使っていないスキルはどれか、毎回打ち直している指示は何か。kerf はこれをあなたの会話記録から調べるので、消すものを記録に基づいて選べます。

## 5分で試す

Claude Code を使ったことのあるリポジトリで実行します。

```bash
npm install -g kerf

# 起動時トークンと改善候補を見る
kerf

# 判断のいらない修正をまとめて当て、前後を比べる
kerf --autofix
```

「CLAUDE.md が大きい」のような候補で `i` を押すと、Claude Code が修正案を作ります。[Claude Code](https://docs.claude.com/en/docs/claude-code) をインストールしてログインしておいてください。

## 手で削る場合との違い

| 手で削る | kerf |
|---------|------|
| CLAUDE.md の重さは勘で判断する | ファイルごと・見出しごとのトークン数が出る |
| 使っていないスキルやプラグインが入ったまま | 会話記録から、最後に使った日順に出る |
| 同じ指示を毎回打ち直す | 複数セッションで繰り返している指示を見つけ、キー1つで CLAUDE.md に足せる |
| CLAUDE.md のパスやコマンドが古くなる | リポジトリと突き合わせて、存在しないものを出す |
| サブエージェントの良し悪しは印象で決める | 手戻り・エラー・報告の長さをエージェントごとに出す |
| 変更の確認や取り消しが面倒 | 書き込む前に必ず差分が出て、履歴から戻せる |

## 必要なもの

- Node.js 22 以上
- Claude Code。kerf は `~/.claude` のファイルを読み、`claude` コマンドに `/context` を聞いて実際のトークン数を取ります。`claude` がなければ手元の推定になり、AI で直す機能は使えません

## クイックスタート

### リポジトリを開く

```bash
cd your-repo
kerf
```

概要には、起動時トークンの内訳と改善候補が出ます。候補で Enter を押すと該当の画面に移り、`e` で編集、`d` でゴミ箱へ、`p` でプラグインの無効化ができます。どの変更も先に差分が出て、`y` を押したときだけ書き込みます。

タブは7つあります。概要、メモリ、スキル、重複、エージェント、使用量、履歴です。メモリでは CLAUDE.md を見出しごとに分けて、どの節が重いかを出します。使用量では、日ごとのトークン、ターン数、会話が要約された回数を見られます。履歴には当てた変更が並び、変更後のセッションがたまると、手戻りや訂正、自動要約が減ったかどうかも出ます。

### まとめて自動修正

```bash
kerf --autofix
```

<p align="center">
  <img src="./assets/autofix.png" alt="修正前後のトークンの見込みと、選べる修正の一覧を表示している自動修正の画面" width="760">
</p>

重複行の削除、使っていないプラグインの無効化、使っていないスキルを隠す、といった判断のいらない修正を選んで、1回の変更としてまとめて当てます。当てたあとは数え直して、起動時トークンの前後を見せます。`u` で全部まとめて戻せます。

### AI で直す

CLAUDE.md の整理やエージェント定義の書き直しには判断が要るので、Claude Code（`claude -p`）に修正案を作らせます。「CLAUDE.md を短くして」と頼むだけでは、Claude には何を残すべきか分からず、当たり障りのない要約が返ってきます。そこで kerf は、過去30日の会話から集めた根拠を一緒に渡します。よく編集しているディレクトリ、繰り返している指示、Claude を訂正した発言、コンテキストがあふれた回数です。

これを見て、Claude は毎回必要なものだけを CLAUDE.md に残します。コードの一部でしか使わない指示は `paths:` 付きのルール（該当ファイルを触ったときだけ読まれる）へ、経緯や現状のメモは `docs/` へ移します。変更ごとの理由が差分の上に出ます。

API キーは要りませんが、Claude Code のプランの使用量を使い、1件に1〜2分かかります。会話をそのまま送ることはしません。ただし根拠には、あなたの発言の抜粋が含まれます。

### サブエージェント（実験的）

<p align="center">
  <img src="./assets/agents.png" alt="サブエージェントごとの実行回数、手戻り、判定を表示しているエージェントタブ" width="760">
</p>

エージェントタブでは、サブエージェントごとの実行回数、所要時間、トークン、ツールのエラーに加えて、手戻り（結果を訂正した、またはやり直しになった割合）を出します。エージェントごとに判定（削除候補・要修正・調整・良好）を付け、その場で定義を編集したり削除したりできます。

手戻り、繰り返している指示、判定のしきい値は、発言の言い回しから推定したものです。目安として見てください。詳細欄には、推定の元になった発言をそのまま出しています。

### 必要なら: セッション開始時の通知と CI

どちらも、使いたい人が自分で入れるものです。入れなければ何も変わりません。

```bash
# 知らせることがあるときだけ、セッションの始めに1行出す
kerf hook install

# CLAUDE.md が上限を超えたり、存在しないファイルを指したりしたら CI を落とす
kerf check
```

`kerf hook install` は、`~/.claude/settings.json` の SessionStart フックに `kerf notify` を足します。起動時のコンテキストが先週より増えたときと、当てた変更の前後比較が出そろったときに知らせます。通知はあなたの画面に出るだけで、Claude のコンテキストには入りません。

## 仕組み

- Claude Code が読み込むのと同じファイルを見つけ、トークン数は `claude -p /context` から取ります。費用はかからず、数秒で終わります。CLAUDE.md の見出しごとの内訳は、手元の推定の比率で割り振ります。
- 使用回数、繰り返している指示、訂正、サブエージェントの実行は、Claude Code が `~/.claude/projects` に残す会話記録から集計します。集計はすべて手元で行います。
- kerf は Claude Code の内部のファイルを読んでいて、その形式は更新で変わることがあります。`kerf doctor` で、今も読めているかを確かめられます。
- 変更は必ず「計画」を作ってから行います。新しい中身を組み立てて差分を見せ、その間にファイルが変わっていないことを確かめてから書き込みます。変更前のファイルは `~/.kerf/backups` に、削除したものは `~/.kerf/trash` に残します。

詳しくは[リファレンス](./reference.ja.md)を見てください。

## 主なコマンド

| コマンド | 説明 |
|---------|------|
| `kerf` | 今のリポジトリの TUI を開く |
| `kerf --autofix` | 直すものを選んでまとめて当て、前後を比べる |
| `kerf todo` | 改善候補を出力する（スクリプト向けに `--json`） |
| `kerf scan` | トークンの内訳（`--json`、`/context` を使わないなら `--estimate`） |
| `kerf dupes` | メモリファイルをまたいだ重複行 |
| `kerf unused` | 最近使っていないスキル |
| `kerf agents` | サブエージェントの性能（`--all` で全リポジトリ） |
| `kerf report` | 起動時トークン、使用量の推移、サブエージェントの判定、変更の効果を HTML にまとめて開く（`--format markdown`、`--out FILE`） |
| `kerf config` | 今の設定を表示する。`kerf config init` でひな形を作る |
| `kerf doctor` | Claude Code のファイルを今も読めているか確かめる |
| `kerf check` | CI や pre-commit 向けに、大きすぎるメモリファイルや古い参照で失敗させる（`--json`、`--strict`） |
| `kerf hook install` | 変化があったときだけ、セッション開始時に知らせる（外すときは `uninstall`） |
| `kerf projects` | Claude Code を使ったリポジトリの一覧 |

## 設定

`~/.kerfconfig` に書くと全リポジトリに、リポジトリ直下の `.kerfconfig` に書くとそのリポジトリだけに効きます。

```ini
editor = nvim
lang = ja

[ai]
model = claude-sonnet-5-5

[thresholds]
large_memory = 1500
rework = 0.25
```

設定できる項目の一覧は[リファレンス](./reference.ja.md#設定)にあります。

## ドキュメント

- [リファレンス](./reference.ja.md): キー操作、kerf が読むもの、改善候補と判定の基準、設定、安全とプライバシー

## コントリビュート

バグ報告や Pull Request は歓迎です。[CONTRIBUTING.md](../CONTRIBUTING.md) を見てください。言語の追加は JSON ファイル1つで済みます。

## ライセンス

MIT
