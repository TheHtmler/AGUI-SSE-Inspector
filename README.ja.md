[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · **日本語**

# AG-UI SSE Inspector

![Chrome Manifest V3](https://img.shields.io/badge/manifest-v3-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

[AG-UI プロトコル](https://github.com/ag-ui-protocol/ag-ui)のイベントストリームをリアルタイムで検査・デバッグ・集約するための Chrome DevTools 拡張機能（Manifest V3）です。

AG-UI のバックエンドは、テキストメッセージ、ツール呼び出し、状態パッチ、リーズニングといったエージェントの活動を SSE または NDJSON イベントとしてストリーミングします。こうしたストリームは Network タブでは追いにくいものです。イベントは生のチャンクとして到着し、本当に知りたいペイロードは何百ものデルタを*集約した*結果だからです。AG-UI SSE Inspector はストリームを発生源でキャプチャし、すべてのイベントを一覧表示し、最終的なメッセージ・ツール呼び出し・状態を再構成します。

![イベントビュー — カテゴリ別バッジ付きのライブ AG-UI イベントストリームと JSON ペイロード詳細](docs/screenshots/events-view.png)

## 機能

**ライブイベントキャプチャ**
- `document_start` のタイミングでページのメインワールド（MAIN world）に `fetch()` と `EventSource` をフックするため、DevTools を開く前に開始されたストリームも取りこぼしません。
- `text/event-stream`、`application/x-ndjson`、`text/x-ndjson`、`application/stream+json`、`application/jsonl` を検出 — レスポンスの `Content-Type` とリクエストの `Accept` ヘッダーの両方を確認します（`*/*` を返すプロキシに有効です）。
- ストリーム先頭のバイト列をスニッフィングして、SSE と NDJSON のフレーミングを自動判別します。

**イベントビュー（Events）**
- すべてのイベントをカテゴリ別のタイプバッジ（lifecycle / text / tool / state / reasoning）付きで一覧表示。
- イベントタイプや接続でフィルタリング。ペイロード全体を対象にした全文検索も可能。
- 詳細ペインにはシンタックスハイライト付きの折りたたみ可能な JSON ツリーを表示。JSON エンコードされた文字列は自動展開し、壊れた JSON はベストエフォートで整形します。

**集約ビュー（Aggregated）**

ストリーミングのデルタを最終結果へ再構成します：
- テキスト／リーズニングメッセージ → デルタを結合し Markdown としてレンダリング。
- ツール呼び出し → デルタから引数を再構築（インクリメンタル型と累積型の両方のデルタパターンに対応）。ツールの実行結果とあわせて表示。
- `STATE_SNAPSHOT` + `STATE_DELTA` → JSON Patch（RFC 6902）でマージ。
- Activity のスナップショット + デルタ → 同様にマージ。
- 接続ごとの分離と重複排除により、並行接続やリトライ接続が集約結果を壊しません。

**堅牢なフック**
- フックはプロパティ getter で自身を固定するため、ページスクリプトや他の拡張機能に後から上書きされません。
- ステータスバーのインジケーターがフックの健全性を表示。ウォッチドッグがフック喪失時に自動で再注入します。
- 上限付きイベントキュー（5,000 件）とオーバーフローカウンターにより、暴走したストリームでもメモリを使い果たしません。

**最小限のフットプリント**
- `permissions` は空配列。`<all_urls>` へのホストアクセスは、検査対象ページへのキャプチャフック注入にのみ使用します。
- プレーンな JavaScript で実装。依存パッケージなし、ビルドステップなし。

## インストール

### Chrome ウェブストアから

近日公開予定。

### ソースから（デベロッパーモード）

1. このリポジトリをクローンします：
   ```bash
   git clone https://github.com/TheHtmler/AGUI-SSE-Inspector.git
   ```
2. Chrome で `chrome://extensions` を開きます（Edge の場合は `edge://extensions`）。
3. **デベロッパーモード**を有効にします（右上のトグル）。
4. **パッケージ化されていない拡張機能を読み込む**をクリックし、クローンしたフォルダーを選択します。
5. DevTools を開くと、**AG-UI SSE** パネルが利用できます。

Chrome、Edge、その他 Manifest V3 の DevTools 拡張機能をサポートする Chromium 系ブラウザで動作します。

## 使い方

1. AG-UI エージェントと通信するページを開きます（CopilotKit や AG-UI の `HttpAgent` で構築されたアプリなど）。
2. DevTools を開き、**AG-UI SSE** タブを選択します。
3. エージェントの実行をトリガーします。**Events** タブにイベントがリアルタイムで表示されます。任意の行をクリックすると完全なペイロードを確認できます。
4. **Aggregated** タブに切り替えると、再構成されたメッセージ、ツール呼び出し、状態、Activity を確認できます。
5. タイプフィルター、接続フィルター、検索ボックスで絞り込めます。**Clear** でキャプチャをリセットします。

> ヒント: フックはすべてのフレーム（`all_frames`）にインストールされるため、iframe 内で動作するエージェントもキャプチャできます。

**任意のイベントの完全な JSON ペイロードを確認：**

![イベント詳細 — 選択したイベントの完全な JSON ペイロード](docs/screenshots/event-detail.png)

**ストリーミングのデルタを最終結果に再構成：**

![集約ビュー — デルタから再構成されたメッセージ、ツール呼び出し、リーズニング、状態](docs/screenshots/aggregated-view.png)

## 仕組み

```
┌─ 検査対象ページ（MAIN world）───────────────┐
│ injected.js が fetch / EventSource をフック  │
│   → SSE / NDJSON チャンクを解析              │
│   → イベントを __AGUI_SSE_QUEUE__ に push   │
└──────────────────┬─────────────────────────┘
                   │ chrome.devtools.inspectedWindow.eval でポーリング
┌──────────────────▼─────────────────────────┐
│ devtools.js  — パネル登録、フックの            │
│                ウォッチドッグと再注入          │
│ panel.js     — イベント一覧、JSON ツリー、     │
│                集約エンジン                  │
└────────────────────────────────────────────┘
```

- **`injected.js`** — どのページスクリプトよりも先にページのメインワールドで実行されるコンテンツスクリプト。`window.fetch` と `window.EventSource` をラップし、ストリーミングレスポンスをパーサーにティー（複製）して、解析したイベントを `window.__AGUI_SSE_QUEUE__` に push します。
- **`devtools/devtools.js`** — DevTools パネルを作成し、フックのヘルスチェックを行います。コンテンツスクリプトが実行されなかった場合（拡張機能の読み込み前に開かれたページなど）は `eval` による注入にフォールバックします。
- **`devtools/panel.js`** — 適応的な間隔（イベントが流れている間は高速化）でキューをポーリングし、イベント一覧と JSON ツリーをレンダリングし、集約エンジン（メッセージ結合、ツール引数の再構築、RFC 6902 JSON Patch）を実行します。

## 開発

ビルドステップはありません。ファイルを編集したら、`chrome://extensions` で再読み込みボタンをクリックし、DevTools を開き直すだけです。

```
├── manifest.json          # MV3 マニフェスト
├── injected.js            # ページコンテキストのフック: fetch / EventSource のインターセプト
├── devtools/
│   ├── devtools.js        # パネル登録 + フックのウォッチドッグ
│   ├── panel.html/.css/.js
└── icons/
```

## プライバシー

すべての処理はブラウザ内でローカルに行われます。この拡張機能はデータを一切収集せず、自身でネットワークリクエストを発行することもありません。検査対象ページがすでに生成しているストリームを観察するだけです。

## コントリビューション

Issue や Pull Request を歓迎します — バグ報告、機能提案、翻訳など何でも。大きな変更の場合は、まず Issue を開いて方針を相談してください。

## ライセンス

[MIT](LICENSE) © 2026 TheHtmler
