<div align="center">
  <a href="https://toolrator.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero_banner_dark.zh-CN.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/hero_banner_light.zh-CN.svg" />
      <img src="./.github/assets/hero_banner_light.zh-CN.svg" alt="Toolrator：面向 Agent Web 的搜索引擎。" width="100%" />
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
    <strong>简体中文</strong> &middot;
    <a href="./README.ja.md">日本語</a> &middot;
    <a href="./README.ko.md">한국어</a> &middot;
    <a href="./README.de.md">Deutsch</a>
  </p>
</div>

## 跳过浏览器，直接调用网站。

**Toolrator 是面向 Agent Web 的开源搜索引擎。** 只需在本地给你的 AI Agent 装一个连接器，它就能从 76,000+ 个在线远程 MCP 网站中找到可用端点并直接从你的电脑发起调用：无云端代理，无厂商锁定，无需逐个配置站点。

---

<div align="center">
  <a href="https://toolrator.org/research/browser-vs-direct">
    <img src="./.github/assets/browser-vs-direct-15s.gif" alt="对比演示：浏览器 Agent 查询伦敦万豪酒店价格耗时 5:22，Toolconnector 通过直接 MCP 调用仅耗时 0:35。" width="100%" />
  </a>
  <p><strong>浏览器：5:22</strong> &nbsp;&middot;&nbsp; <strong>直接调用（Toolconnector）：0:35</strong> &nbsp;&middot;&nbsp; <a href="https://toolrator.org/research/browser-vs-direct">完整基准测试</a></p>
</div>

---

## 安装

所有客户端的完整安装指南见 **[toolrator.org/install](https://toolrator.org/install)**。搜索和公开网站无需注册账号即可直接使用。

| 客户端 | 安装方式 |
| :--- | :--- |
| **Claude Code** | `/plugin marketplace add toolrator/Toolrator`，然后 `/plugin install toolrator@toolrator` |
| **Cursor** | [**安装到 Cursor**](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) |
| **Gemini CLI** | `gemini extensions install https://github.com/toolrator/Toolrator` |
| **Codex**（CLI 和桌面端） | `codex plugin marketplace add toolrator/Toolrator`，然后在 `/plugins` 中安装 |
| **GitHub Copilot CLI** | `copilot plugin marketplace add toolrator/Toolrator`，然后 `copilot plugin install toolrator@toolrator` |
| **VS Code** | [**安装到 VS Code**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) &nbsp;&middot;&nbsp; [**Insiders**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) |
| **Claude Desktop**（无需 Node） | 下载 [**`toolrator.mcpb`**](https://toolrator.org/install/toolrator.mcpb) &rarr; **Settings &rarr; Desktop app &rarr; Extensions &rarr; Manage**，拖入即可 |
| **Kiro** | [**安装到 Kiro**](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) |
| **OpenCode** | `opencode mcp add toolrator --global -- npx -y @toolrator/toolconnector@latest` |

**任意 stdio MCP 客户端（Node.js &ge; 20）：**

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
<summary><b>OpenCode 手动配置（<code>opencode.json</code>）</b></summary>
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

**Agent 技能（CLI，无需 MCP 配置）：** `npx skills add toolrator/Toolrator`（安装 `mcp-search`、`remote-mcp`、`api-discovery`、`domain-check`）。

### 装好立刻试试

把这段提示词粘贴给你的 Agent：

```text
Find a free, no-login MCP site for live Earth events and tell me the top 3 notable events happening right now (storms, earthquakes, or volcanoes).
```

它会自动找到 [**EarthBrowser**](https://earthbrowser.com/mcp)（免费、免登录、只读工具），直接从你的机器调用，零配置。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/demo_flow_dark.zh-CN.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/demo_flow_light.zh-CN.svg" />
    <img src="./.github/assets/demo_flow_light.zh-CN.svg" alt="示例流程：询问实时地球事件，Toolrator 找到 earthbrowser.com/mcp，直接从本地调用并返回 3 个活跃事件。" width="100%" />
  </picture>
</div>

### 克制、透明、不添乱

- **直连目标站点：** 请求直接从你的电脑发往远程 MCP 网站，`toolrator.org` 不经过调用链路。
- **密钥留在本地：** OAuth 令牌和 API Key 存储在本地文件（`0600`）。API Key 在终端输入，Agent 永远看不到；带凭据的非只读调用会先征求确认（没有弹窗的宿主默认拒绝）。
- **开源（Apache-2.0）：** 随时可替换搜索后端或自托管整套栈。
- **可下载索引：** 前往 [**toolrator.org/docs/search/search-index-dump**](https://toolrator.org/docs/search/search-index-dump) 导出索引（需免费账号）。

---

## 工作原理

```mermaid
graph LR
    Agent["AI Agent / IDE"] <-->|stdio MCP| TC["@toolrator/toolconnector<br/>(本地运行)"]
    TC -->|1. 搜索 / 域名解析| Search["Toolhub 搜索引擎<br/>(toolrator.org 或自托管)"]
    TC <==>|2. 直接 MCP 调用| S1["远程 MCP 站点 A"]
    TC <==>|2. 直接 MCP 调用| S2["远程 MCP 站点 B"]
```

Agent 上下文里只需要 **3 个工具**（而不是几百个用不到的 schema）：`search_mcp_ecosystem`、`mcp_server`、`manage_auth`。

| 包 | 分发方式 | 作用 |
| :--- | :--- | :--- |
| [**`packages/toolconnector`**](./packages/toolconnector/README.md) | [`@toolrator/toolconnector`](https://www.npmjs.com/package/@toolrator/toolconnector) | 本地 stdio MCP 客户端：搜索 Agent Web、解析域名、直连远程端点（`0.6.0+` 也支持一次性 CLI 命令）。 |
| [**`packages/toolhub`**](./packages/toolhub/README.md) | 源码 / Docker | 自带嵌入式 SQLite 目录的搜索引擎和爬虫，支持 `.well-known` 发现与健康/认证探测。 |
| [**`packages/toolpanel`**](./packages/toolpanel/README.md) | [`@toolrator/toolpanel`](https://www.npmjs.com/package/@toolrator/toolpanel) | 本地 Web 界面（仅监听回环地址），用于管理搜索后端和自托管 Toolhub 索引。 |

---

## Agent Web README 徽章

展示你的网站可被 AI Agent 发现。只有同时发布以下**三项**时，徽章才会变绿（`ready`）：`/.well-known/ai-catalog.json`、MCP Server Card，以及 Official MCP Registry 中的有效记录。

[![agent web](https://toolrator.org/api/badge/toolrator.org.svg)](https://toolrator.org/research/mcp-web?domain=toolrator.org)

把 `example.com` 换成你的域名：

```markdown
[![agent web](https://toolrator.org/api/badge/example.com.svg)](https://toolrator.org/research/mcp-web?domain=example.com)
```

在 **[toolrator.org/research/mcp-web](https://toolrator.org/research/mcp-web)** 检测任意域名 &middot; 接入指南：**[toolrator.org/docs/enable-mcp](https://toolrator.org/docs/enable-mcp)**

---

## 研究与开放数据

实时测量见 **[toolrator.org/research](https://toolrator.org/research)**（更新于 2026 年 12 月 28 日）：

- **[公开工具探测](https://toolrator.org/research/report)**：76,361 个活跃站点上 336,553 个只读工具的健康度、登录墙、付费墙和错误率。
- **[远程 MCP 搜索对比](https://toolrator.org/research/remote-mcp-search)**：16 个远程 MCP 搜索引擎横向对比。Toolrator 以 7.5/10 排名第一（12 月 24 日空词测试曾返回无关结果，12 月 28 日已修复零词匹配情况）。
- **[浏览器 vs. 直连](https://toolrator.org/research/browser-vs-direct)**：11 个实时任务中，**Token 减少 11.6 倍**（30.7M vs. 2.65M），**速度提升 3.9 倍**。
- **[Web 上的 MCP](https://toolrator.org/research/mcp-web)**：每周追踪：**1,467 个**可达头部网站中有 **20 个**（1.36%）支持 MCP。
- **[工具标签与协议](https://toolrator.org/research/catalog)**：76,361 个活跃站点共 633,867 个已索引工具（费用、登录和协议分布）。
- **[搜索索引导出](https://toolrator.org/docs/search/search-index-dump)**：包含 `servers.json` 的 ZIP 归档（需免费账号）。

---

## 自托管

在本地或自己的服务器上运行完整的搜索与控制面板：

```bash
# 1. 启动 Toolhub（快速本地测试用 memory；生产环境用 Meilisearch）
cd packages/toolhub && npm install && SEARCH_BACKEND=memory npm run dev
# -> http://127.0.0.1:7600

# 2. 在第二个终端启动 Toolpanel（Node.js >= 22.9）
npx -y @toolrator/toolpanel@latest
# -> http://127.0.0.1:7800
```

在 MCP 客户端配置中设置 `TOOLPANEL_URL=http://127.0.0.1:7800`、`CONNECTOR_SEARCH_CONFIG_MODE=toolpanel` 和 `CONNECTOR_API_KEY=toolpanel-local`。Meilisearch、向量模型和 Docker 部署详见 [**`packages/toolhub/README.md`**](./packages/toolhub/README.md)。

---

## 隐私与数据共享

**调用结果共享默认关闭。** 首次配合 `toolrator.org` 使用时，Toolconnector 会询问一次是否共享匿名调用结果（来自搜索结果的站点地址、工具名、结果类别、排名、本地脱敏后的搜索词，以及每 30 天轮换的随机 ID）。绝不发送工具参数、返回内容、请求头、令牌、凭据，以及手动输入或私有地址。

随时可通过 `TOOLRATOR_TELEMETRY=off` 或 `manage_auth { action: "data_sharing", answer: "no" }` 关闭。详情：[toolrator.org/privacy](https://toolrator.org/privacy)。

---

## 常见问题

<details>
<summary><b>为什么 Toolrator 不在 Claude 或 ChatGPT 插件商店里？</b></summary>
<br />
这些目录只收录连接到发布者自有服务器或预先审核通过的集成。Toolrator 做的正好相反：搜索开放的 Agent Web 并直连任何人运营的端点。请通过 <a href="https://toolrator.org/install">toolrator.org/install</a>、npm 或本仓库安装。
</details>

<details>
<summary><b>Toolconnector 的本地配置存在哪里？</b></summary>
<br />

- **Windows：** `%APPDATA%\toolconnector\`
- **macOS：** `~/Library/Application Support/toolconnector/`
- **Linux：** `$XDG_CONFIG_HOME/toolconnector/` 或 `~/.config/toolconnector/`

可通过 `CONNECTOR_CONFIG_DIR` 覆盖。完整参考：[packages/toolconnector/README.md](./packages/toolconnector/README.md)。
</details>

<details>
<summary><b>支持哪个 MCP 协议版本？</b></summary>
<br />
基于 <a href="https://modelcontextprotocol.io/specification/2026-07-28">MCP 2026-07-28</a>（无状态、<code>server/discover</code>、Streamable HTTP、MRTR、Tasks、CacheableResult），并自动兼容旧版 <code>2025-11-25</code> 服务端。完整兼容矩阵：<a href="./packages/toolconnector/MCP-FEATURES.md">packages/toolconnector/MCP-FEATURES.md</a>。
</details>

---

## 贡献与安全

- **Issue 与 PR：** [GitHub Issues](https://github.com/toolrator/Toolrator/issues) &middot; [`CONTRIBUTING.md`](./CONTRIBUTING.md) &middot; [`AGENTS.md`](./AGENTS.md)
- **讨论：** [GitHub Discussions](https://github.com/toolrator/Toolrator/discussions)
- **安全漏洞反馈：** `security@toolrator.org`，详见 [`SECURITY.md`](./SECURITY.md)（请勿公开提交 Issue）

## 许可证

[Apache-2.0](./LICENSE)：开放基础设施，无锁定。
