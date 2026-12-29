<div align="center">
  <a href="https://toolrator.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero_banner_dark.ko.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/hero_banner_light.ko.svg" />
      <img src="./.github/assets/hero_banner_light.ko.svg" alt="Toolrator: 에이전트 웹을 위한 검색 엔진." width="100%" />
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
    <a href="./README.ja.md">日本語</a> &middot;
    <strong>한국어</strong> &middot;
    <a href="./README.de.md">Deutsch</a>
  </p>
</div>

## 브라우저 없이, 사이트를 직접 호출하세요.

**Toolrator는 에이전트 웹을 위한 오픈소스 검색 엔진입니다.** 로컬 커넥터 하나만 설치하면 AI 에이전트가 76,000개 이상의 활성 원격 MCP 사이트를 찾아 내 컴퓨터에서 직접 호출할 수 있습니다. 클라우드 프록시 없음, 종속 없음, 사이트별 개별 설정도 필요 없습니다.

---

<div align="center">
  <a href="https://toolrator.org/research/browser-vs-direct">
    <img src="./.github/assets/browser-vs-direct-15s.gif" alt="비교 데모: 브라우저 에이전트는 런던 메리어트 호텔 가격 확인에 5:22가 걸리지만, Toolconnector는 직접 MCP 호출로 0:35 만에 끝냅니다." width="100%" />
  </a>
  <p><strong>브라우저: 5:22</strong> &nbsp;&middot;&nbsp; <strong>직접 호출 (Toolconnector): 0:35</strong> &nbsp;&middot;&nbsp; <a href="https://toolrator.org/research/browser-vs-direct">전체 벤치마크</a></p>
</div>

---

## 설치

모든 앱의 상세 설치 안내는 **[toolrator.org/install](https://toolrator.org/install)**에서 확인할 수 있습니다. 검색과 공개 사이트 이용은 계정 없이 바로 됩니다.

| 클라이언트 | 설치 |
| :--- | :--- |
| **Claude Code** | `/plugin marketplace add toolrator/Toolrator` 후 `/plugin install toolrator@toolrator` |
| **Cursor** | [**Cursor에 설치**](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) |
| **Gemini CLI** | `gemini extensions install https://github.com/toolrator/Toolrator` |
| **Codex** (CLI & 데스크톱) | `codex plugin marketplace add toolrator/Toolrator` 후 `/plugins`에서 설치 |
| **GitHub Copilot CLI** | `copilot plugin marketplace add toolrator/Toolrator` 후 `copilot plugin install toolrator@toolrator` |
| **VS Code** | [**VS Code에 설치**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) &nbsp;&middot;&nbsp; [**Insiders**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) |
| **Claude Desktop** (Node 불필요) | [**`toolrator.mcpb`**](https://toolrator.org/install/toolrator.mcpb) 다운로드 &rarr; **Settings &rarr; Desktop app &rarr; Extensions &rarr; Manage**에 드래그 |
| **Kiro** | [**Kiro에 설치**](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) |
| **OpenCode** | `opencode mcp add toolrator --global -- npx -y @toolrator/toolconnector@latest` |

**모든 stdio MCP 클라이언트 (Node.js &ge; 20):**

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
<summary><b>OpenCode 수동 설정 (<code>opencode.json</code>)</b></summary>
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

**에이전트 스킬 (CLI, MCP 설정 불필요):** `npx skills add toolrator/Toolrator` (`mcp-search`, `remote-mcp`, `api-discovery`, `domain-check` 추가).

### 설치 후 바로 해보기

에이전트에 아래 프롬프트를 붙여 넣어 보세요:

```text
Find a free, no-login MCP site for live Earth events and tell me the top 3 notable events happening right now (storms, earthquakes, or volcanoes).
```

별도 설정 없이 [**EarthBrowser**](https://earthbrowser.com/mcp)(무료, 로그인 불필요, 읽기 전용 도구)를 찾아 내 컴퓨터에서 직접 호출합니다.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/demo_flow_dark.ko.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/demo_flow_light.ko.svg" />
    <img src="./.github/assets/demo_flow_light.ko.svg" alt="동작 예시: 실시간 지구 이벤트를 물으면 Toolrator가 earthbrowser.com/mcp를 찾아 직접 호출하고 3개 이벤트를 반환합니다." width="100%" />
  </picture>
</div>

### 방해하지 않는 설계

- **직접 호출:** 요청은 내 컴퓨터에서 원격 MCP 사이트로 곧바로 전송됩니다. `toolrator.org`는 호출 경로를 거치지 않습니다.
- **키는 로컬에 보관:** OAuth 토큰과 API 키는 로컬 파일(`0600`)에 저장됩니다. API 키는 터미널에 입력하므로 에이전트가 볼 수 없으며, 인증 정보가 필요한 비읽기 전용 호출은 실행 전 확인을 받습니다(확인창이 없는 앱에서는 거부).
- **오픈소스 (Apache-2.0):** 언제든 검색 백엔드를 바꾸거나 전체 스택을 직접 호스팅할 수 있습니다.
- **인덱스 다운로드:** [**toolrator.org/docs/search/search-index-dump**](https://toolrator.org/docs/search/search-index-dump)에서 내려받을 수 있습니다(무료 계정 필요).

---

## 동작 방식

```mermaid
graph LR
    Agent["AI 에이전트 / IDE"] <-->|stdio MCP| TC["@toolrator/toolconnector<br/>(로컬 실행)"]
    TC -->|1. 검색 / 도메인 조회| Search["Toolhub 검색 엔진<br/>(toolrator.org 또는 셀프 호스팅)"]
    TC <==>|2. 직접 MCP 호출| S1["원격 MCP 사이트 A"]
    TC <==>|2. 직접 MCP 호출| S2["원격 MCP 사이트 B"]
```

수백 개의 스키마 대신 에이전트에는 **3개 도구**만 노출됩니다: `search_mcp_ecosystem`, `mcp_server`, `manage_auth`.

| 패키지 | 배포처 | 역할 |
| :--- | :--- | :--- |
| [**`packages/toolconnector`**](./packages/toolconnector/README.md) | [`@toolrator/toolconnector`](https://www.npmjs.com/package/@toolrator/toolconnector) | 로컬 stdio MCP 클라이언트. 검색, 도메인 조회, 원격 엔드포인트 직접 호출(`0.6.0+` 원샷 CLI 지원). |
| [**`packages/toolhub`**](./packages/toolhub/README.md) | 소스 / Docker | 내장 SQLite 카탈로그가 포함된 검색 엔진 및 크롤러. `.well-known` 탐색 및 상태·인증 점검 수행. |
| [**`packages/toolpanel`**](./packages/toolpanel/README.md) | [`@toolrator/toolpanel`](https://www.npmjs.com/package/@toolrator/toolpanel) | 검색 백엔드와 셀프 호스팅 Toolhub 인덱스를 관리하는 로컬 웹 UI(루프백 전용). |

---

## Agent Web README 배지

웹사이트가 AI 에이전트에게 발견 가능한 상태임을 표시하세요. `/.well-known/ai-catalog.json`, MCP Server Card, Official MCP Registry 활성 항목 **세 가지를 모두** 게시하면 초록색(`ready`)이 됩니다.

[![agent web](https://toolrator.org/api/badge/toolrator.org.svg)](https://toolrator.org/research/mcp-web?domain=toolrator.org)

`example.com`을 내 도메인으로 바꾸세요:

```markdown
[![agent web](https://toolrator.org/api/badge/example.com.svg)](https://toolrator.org/research/mcp-web?domain=example.com)
```

도메인 확인: **[toolrator.org/research/mcp-web](https://toolrator.org/research/mcp-web)** &middot; 설정 가이드: **[toolrator.org/docs/enable-mcp](https://toolrator.org/docs/enable-mcp)**

---

## 리서치 및 공개 데이터

실시간 측정 결과: **[toolrator.org/research](https://toolrator.org/research)** (2026년 12월 28일 기준):

- **[공개 도구 점검](https://toolrator.org/research/report):** 76,361개 활성 서버의 읽기 전용 도구 336,553개에 대한 상태, 로그인 벽, 유료 벽, 오류율.
- **[원격 MCP 검색 비교](https://toolrator.org/research/remote-mcp-search):** 원격 MCP 검색 엔진 16개 비교. Toolrator가 7.5/10으로 1위(12월 24일 가짜 검색어 테스트에서 무관한 결과가 나왔으며 12월 28일 0단어 일치 필터로 수정).
- **[브라우저 vs. 직접 호출](https://toolrator.org/research/browser-vs-direct):** 11개 라이브 작업에서 **토큰 11.6배 절감**(30.7M vs. 2.65M), **속도 3.9배 향상**.
- **[웹의 MCP 현황](https://toolrator.org/research/mcp-web):** 주간 트래커: 접근 가능한 주요 사이트 **1,467개 중 20개**(1.36%)가 MCP 지원.
- **[도구 라벨 및 프로토콜](https://toolrator.org/research/catalog):** 76,361개 활성 사이트의 인덱싱된 도구 633,867개(비용, 로그인, 프로토콜 분포).
- **[검색 인덱스 내보내기](https://toolrator.org/docs/search/search-index-dump):** `servers.json`이 포함된 ZIP 아카이브(무료 계정 필요).

---

## 셀프 호스팅

로컬 또는 자체 서버에서 검색과 제어 UI를 모두 실행할 수 있습니다:

```bash
# 1. Toolhub 실행 (빠른 로컬 테스트는 memory, 프로덕션은 Meilisearch)
cd packages/toolhub && npm install && SEARCH_BACKEND=memory npm run dev
# -> http://127.0.0.1:7600

# 2. 두 번째 터미널에서 Toolpanel 실행 (Node.js >= 22.9)
npx -y @toolrator/toolpanel@latest
# -> http://127.0.0.1:7800
```

MCP 클라이언트 설정에 `TOOLPANEL_URL=http://127.0.0.1:7800`, `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`, `CONNECTOR_API_KEY=toolpanel-local`을 넣으세요. Meilisearch, 임베딩, Docker 배포는 [**`packages/toolhub/README.md`**](./packages/toolhub/README.md)를 참고하세요.

---

## 개인정보 및 데이터 공유

**호출 결과 공유는 기본값으로 꺼져 있습니다.** `toolrator.org`를 처음 사용할 때 익명 호출 결과(검색 결과에 나온 서버 URL, 도구 이름, 결과 유형, 순위, 로컬에서 정제된 검색어, 30일마다 교체되는 무작위 ID) 공유 여부를 한 번만 묻습니다. 도구 인자, 응답 본문, 헤더, 토큰, 자격 증명, 직접 입력하거나 사설 주소인 URL은 전송하지 않습니다.

`TOOLRATOR_TELEMETRY=off` 또는 `manage_auth { action: "data_sharing", answer: "no" }`로 언제든 끌 수 있습니다. 상세: [toolrator.org/privacy](https://toolrator.org/privacy).

---

## FAQ

<details>
<summary><b>Claude나 ChatGPT 플러그인 디렉터리에 없는 이유는 무엇인가요?</b></summary>
<br />
해당 디렉터리는 게시자가 직접 소유하거나 사전 승인된 서버에 연결되는 통합만 허용합니다. Toolrator는 반대로 누구나 운영하는 오픈 에이전트 웹을 검색하고 직접 연결합니다. <a href="https://toolrator.org/install">toolrator.org/install</a>, npm, 또는 이 저장소에서 설치하세요.
</details>

<details>
<summary><b>Toolconnector 로컬 설정은 어디에 저장되나요?</b></summary>
<br />

- **Windows:** `%APPDATA%\toolconnector\`
- **macOS:** `~/Library/Application Support/toolconnector/`
- **Linux:** `$XDG_CONFIG_HOME/toolconnector/` 또는 `~/.config/toolconnector/`

`CONNECTOR_CONFIG_DIR`로 변경할 수 있습니다. 전체 참고: [packages/toolconnector/README.md](./packages/toolconnector/README.md).
</details>

<details>
<summary><b>어떤 MCP 프로토콜 버전을 지원하나요?</b></summary>
<br />
<a href="https://modelcontextprotocol.io/specification/2026-07-28">MCP 2026-07-28</a>(무상태, <code>server/discover</code>, Streamable HTTP, MRTR, Tasks, CacheableResult)을 기준으로 하며, 기존 <code>2025-11-25</code> 서버도 자동 폴백으로 지원합니다. 전체 호환표: <a href="./packages/toolconnector/MCP-FEATURES.md">packages/toolconnector/MCP-FEATURES.md</a>.
</details>

---

## 기여 및 보안

- **이슈 & PR:** [GitHub Issues](https://github.com/toolrator/Toolrator/issues) &middot; [`CONTRIBUTING.md`](./CONTRIBUTING.md) &middot; [`AGENTS.md`](./AGENTS.md)
- **토론:** [GitHub Discussions](https://github.com/toolrator/Toolrator/discussions)
- **보안 제보:** `security@toolrator.org` ([`SECURITY.md`](./SECURITY.md) 참고, 공개 이슈 금지)

## 라이선스

[Apache-2.0](./LICENSE): 종속 없는 오픈 인프라.
