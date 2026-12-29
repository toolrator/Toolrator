<div align="center">
  <a href="https://toolrator.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero_banner_dark.ja.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/hero_banner_light.ja.svg" />
      <img src="./.github/assets/hero_banner_light.ja.svg" alt="Toolrator：エージェント Web の検索エンジン。" width="100%" />
    </picture>
  </a>

  <p>
    <a href="https://www.npmjs.com/package/@toolrator/toolconnector"><img src="https://img.shields.io/npm/v/@toolrator/toolconnector?style=flat-square&logo=npm&label=npm&color=235bc2" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-171c24?style=flat-square" alt="Apache-2.0 License" /></a>
    <a href="https://github.com/toolrator/Toolrator/actions"><img src="https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolconnector-ci.yml?style=flat-square&label=CI" alt="CI status" /></a>
    <a href="https://toolrator.org/research/mcp-web?domain=toolrator.org"><img src="https://toolrator.org/api/badge/toolrator.org.svg" alt="agent web: ready" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> &middot;
    <a href="./README.zh-CN.md">简体中文</a> &middot;
    <strong>日本語</strong> &middot;
    <a href="./README.ko.md">한국어</a> &middot;
    <a href="./README.de.md">Deutsch</a>
  </p>
</div>

## ブラウザを使わず、サイトを直接呼び出す。

**Toolrator はエージェント Web のためのオープンソース検索エンジンです。** ローカルにコネクタを 1 つ入れるだけで、AI エージェントが 76,000 以上の稼働中リモート MCP サイトを見つけ、あなたのマシンから直接呼び出せます。クラウドプロキシなし、ロックインなし、サイトごとの個別設定も不要です。

---

<div align="center">
  <a href="https://toolrator.org/research/browser-vs-direct">
    <img src="./.github/assets/browser-vs-direct-15s.gif" alt="比較デモ: ブラウザエージェントがロンドンのマリオットホテルの料金を調べるのに 5:22 かかる一方、Toolconnector は直接 MCP 呼び出しで 0:35 で完了。" width="100%" />
  </a>
  <p><strong>ブラウザ: 5:22</strong> &nbsp;&middot;&nbsp; <strong>直接呼び出し (Toolconnector): 0:35</strong> &nbsp;&middot;&nbsp; <a href="https://toolrator.org/research/browser-vs-direct">ベンチマーク詳細</a></p>
</div>

---

## インストール

各アプリ向けの手順は **[toolrator.org/install](https://toolrator.org/install)** にまとめています。検索と公開サイトの利用にアカウントは不要です。

| クライアント | インストール方法 |
| :--- | :--- |
| **Claude Code** | `/plugin marketplace add toolrator/Toolrator` のあと `/plugin install toolrator@toolrator` |
| **Cursor** | [**Cursor にインストール**](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) |
| **Gemini CLI** | `gemini extensions install https://github.com/toolrator/Toolrator` |
| **Codex** (CLI & デスクトップ) | `codex plugin marketplace add toolrator/Toolrator` のあと `/plugins` からインストール |
| **GitHub Copilot CLI** | `copilot plugin marketplace add toolrator/Toolrator` のあと `copilot plugin install toolrator@toolrator` |
| **VS Code** | [**VS Code にインストール**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) &nbsp;&middot;&nbsp; [**Insiders**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) |
| **Claude Desktop** (Node 不要) | [**`toolrator.mcpb`**](https://toolrator.org/install/toolrator.mcpb) をダウンロード &rarr; **Settings &rarr; Desktop app &rarr; Extensions &rarr; Manage** にドラッグ |
| **Kiro** | [**Kiro にインストール**](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) |
| **OpenCode** | `opencode mcp add toolrator --global -- npx -y @toolrator/toolconnector@latest` |

**その他の stdio MCP クライアント (Node.js &ge; 20):**

```json
{
  "mcpServers": {
    "toolrator": {
      "command": "npx",
      "args": ["-y", "@toolrator/toolconnector@latest"]
    }
  }
}
```

<details>
<summary><b>OpenCode 手動設定 (<code>opencode.json</code>)</b></summary>
<br />

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "toolrator": {
        "type": "local",
        "command": ["npx", "-y", "@toolrator/toolconnector@latest"]
      }
    }
  }
}
```

</details>

**エージェントスキル (CLI、MCP 設定不要):** `npx skills add toolrator/Toolrator` (`mcp-search`、`remote-mcp`、`api-discovery`、`domain-check` を追加)。

### インストール直後に試す

エージェントに次のプロンプトを貼り付けてみてください:

```text
Find a free, no-login MCP site for live Earth events and tell me the top 3 notable events happening right now (storms, earthquakes, or volcanoes).
```

[**EarthBrowser**](https://earthbrowser.com/mcp) (無料、ログイン不要、読み取り専用ツール) を見つけ、設定ゼロであなたのマシンから直接呼び出します。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/demo_flow_dark.ja.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/demo_flow_light.ja.svg" />
    <img src="./.github/assets/demo_flow_light.ja.svg" alt="動作例: リアルタイムの地球イベントを尋ねると、Toolrator が earthbrowser.com/mcp を見つけて直接呼び出し、3 件のイベントを返します。" width="100%" />
  </picture>
</div>

### 邪魔にならない設計

- **直接通信:** リクエストはあなたのマシンからリモート MCP サイトへ直接送られます。`toolrator.org` は通信経路に入りません。
- **キーはローカルに保存:** OAuth トークンと API キーはローカルファイル (`0600`) に保管されます。API キーはターミナルで入力するためエージェントからは見えず、認証情報を使う非読み取り専用呼び出しは事前に確認を求めます (ダイアログのない環境では実行せず拒否)。
- **オープンソース (Apache-2.0):** 検索バックエンドの差し替えやスタック全体のセルフホストが自由に行えます。
- **インデックスのエクスポート:** [**toolrator.org/docs/search/search-index-dump**](https://toolrator.org/docs/search/search-index-dump) からダウンロードできます (無料アカウントが必要)。

---

## 仕組み

```mermaid
graph LR
    Agent["AI エージェント / IDE"] <-->|stdio MCP| TC["@toolrator/toolconnector<br/>(ローカル実行)"]
    TC -->|1. 検索 / ドメイン解決| Search["Toolhub 検索エンジン<br/>(toolrator.org またはセルフホスト)"]
    TC <==>|2. 直接 MCP 呼び出し| S1["リモート MCP サイト A"]
    TC <==>|2. 直接 MCP 呼び出し| S2["リモート MCP サイト B"]
```

何百ものスキーマの代わりに、エージェントに渡すツールは **`search_mcp_ecosystem`、`mcp_server`、`manage_auth` の 3 つだけ**です。

| パッケージ | 配布先 | 役割 |
| :--- | :--- | :--- |
| [**`packages/toolconnector`**](./packages/toolconnector/README.md) | [`@toolrator/toolconnector`](https://www.npmjs.com/package/@toolrator/toolconnector) | ローカル stdio MCP クライアント。検索、ドメイン解決、リモート直接呼び出しを担当 (`0.6.0+` はワンショット CLI 対応)。 |
| [**`packages/toolhub`**](./packages/toolhub/README.md) | ソース / Docker | SQLite カタログ内蔵の検索エンジン兼クローラー。`.well-known` 検出とヘルス・認証プローブを実行。 |
| [**`packages/toolpanel`**](./packages/toolpanel/README.md) | [`@toolrator/toolpanel`](https://www.npmjs.com/package/@toolrator/toolpanel) | 検索バックエンドとセルフホスト Toolhub インデックスを管理するローカル Web UI (ループバック限定)。 |

---

## Agent Web README バッジ

自分のサイトが AI エージェントから発見可能であることを示せます。`/.well-known/ai-catalog.json`、MCP Server Card、Official MCP Registry の有効エントリの **3 つすべて**を公開しているときだけ緑色 (`ready`) になります。

[![agent web](https://toolrator.org/api/badge/toolrator.org.svg)](https://toolrator.org/research/mcp-web?domain=toolrator.org)

`example.com` を自分のドメインに置き換えて使います:

```markdown
[![agent web](https://toolrator.org/api/badge/example.com.svg)](https://toolrator.org/research/mcp-web?domain=example.com)
```

任意のドメインを **[toolrator.org/research/mcp-web](https://toolrator.org/research/mcp-web)** で確認 &middot; 設定ガイド: **[toolrator.org/docs/enable-mcp](https://toolrator.org/docs/enable-mcp)**

---

## リサーチと公開データ

最新の計測データは **[toolrator.org/research](https://toolrator.org/research)** で公開しています (2026 年 12 月 28 日更新):

- **[公開ツールプローブ](https://toolrator.org/research/report):** 76,361 個の稼働サーバー上にある 336,553 個の読み取り専用ツールの稼働状況、ログイン壁、課金壁、エラー率。
- **[リモート MCP 検索比較](https://toolrator.org/research/remote-mcp-search):** 16 個のリモート MCP 検索エンジンを横並び比較。Toolrator は 7.5/10 で最高評価 (12 月 24 日の架空クエリテストでは無関係な結果を返していましたが、12 月 28 日にゼロ語一致クエリを修正済み)。
- **[ブラウザ vs. 直接呼び出し](https://toolrator.org/research/browser-vs-direct):** 11 件のライブタスクで **トークン 11.6 倍削減** (30.7M vs. 2.65M)、**速度 3.9 倍高速化**。
- **[Web 上の MCP](https://toolrator.org/research/mcp-web):** 週次トラッカー。到達可能な主要サイト **1,467 件中 20 件** (1.36%) が MCP に対応。
- **[ツールラベルとプロトコル](https://toolrator.org/research/catalog):** 76,361 個の稼働サイトにある 633,867 個のインデックス済みツール (課金、ログイン、プロトコル内訳)。
- **[検索インデックスのエクスポート](https://toolrator.org/docs/search/search-index-dump):** `servers.json` を含む ZIP アーカイブ (無料アカウントが必要)。

---

## セルフホスト

検索エンジンと管理 UI をローカルまたは自前サーバーで動かせます:

```bash
# 1. Toolhub を起動 (手元の簡易テストは memory、本番は Meilisearch)
cd packages/toolhub && npm install && SEARCH_BACKEND=memory npm run dev
# -> http://127.0.0.1:7600

# 2. 別のターミナルで Toolpanel を起動 (Node.js >= 22.9)
npx -y @toolrator/toolpanel@latest
# -> http://127.0.0.1:7800
```

MCP クライアント設定で `TOOLPANEL_URL=http://127.0.0.1:7800`、`CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`、`CONNECTOR_API_KEY=toolpanel-local` を指定します。Meilisearch、Embedding、Docker デプロイは [**`packages/toolhub/README.md`**](./packages/toolhub/README.md) を参照してください。

---

## プライバシーとデータ共有

**呼び出し結果の共有はデフォルトでオフです。** `toolrator.org` で初めて使うとき、匿名の呼び出し結果 (検索で見つかったサーバー URL、ツール名、結果種別、順位、ローカルでサニタイズした検索語、30 日ごとにローテーションするランダム ID) を共有するかを一度だけ確認します。ツールの引数、出力、ヘッダー、トークン、認証情報、手入力やプライベート URL は一切送信しません。

`TOOLRATOR_TELEMETRY=off` または `manage_auth { action: "data_sharing", answer: "no" }` でいつでも停止できます。詳細: [toolrator.org/privacy](https://toolrator.org/privacy)。

---

## FAQ

<details>
<summary><b>なぜ Claude や ChatGPT のプラグインディレクトリに載っていないのですか?</b></summary>
<br />
これらのディレクトリは、発行元が所有するサーバーか事前承認済みサーバーに接続する統合しか受け付けません。Toolrator の目的はその逆で、誰もが運営するオープンなエージェント Web を検索し直接接続することです。<a href="https://toolrator.org/install">toolrator.org/install</a>、npm、またはこのリポジトリからインストールしてください。
</details>

<details>
<summary><b>ローカル設定ファイルはどこに保存されますか?</b></summary>
<br />

- **Windows:** `%APPDATA%\toolconnector\`
- **macOS:** `~/Library/Application Support/toolconnector/`
- **Linux:** `$XDG_CONFIG_HOME/toolconnector/` または `~/.config/toolconnector/`

`CONNECTOR_CONFIG_DIR` で変更できます。詳細: [packages/toolconnector/README.md](./packages/toolconnector/README.md)。
</details>

<details>
<summary><b>どの MCP プロトコルリビジョンに対応していますか?</b></summary>
<br />
<a href="https://modelcontextprotocol.io/specification/2026-07-28">MCP 2026-07-28</a> (ステートレス、<code>server/discover</code>、Streamable HTTP、MRTR、Tasks、CacheableResult) を基準とし、従来の <code>2025-11-25</code> サーバーにも自動フォールバックします。対応表: <a href="./packages/toolconnector/MCP-FEATURES.md">packages/toolconnector/MCP-FEATURES.md</a>。
</details>

---

## コントリビューションとセキュリティ

- **Issue・PR:** [GitHub Issues](https://github.com/toolrator/Toolrator/issues) &middot; [`CONTRIBUTING.md`](./CONTRIBUTING.md) &middot; [`AGENTS.md`](./AGENTS.md)
- **ディスカッション:** [GitHub Discussions](https://github.com/toolrator/Toolrator/discussions)
- **セキュリティ報告:** `security@toolrator.org` ([`SECURITY.md`](./SECURITY.md) を参照。公開 Issue は作成しないでください)

## ライセンス

[Apache-2.0](./LICENSE): ロックインのないオープンインフラ。
