<div align="center">
  <a href="https://toolrator.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero_banner_dark.de.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/hero_banner_light.de.svg" />
      <img src="./.github/assets/hero_banner_light.de.svg" alt="Toolrator: Suchmaschine fürs Agenten-Web." width="100%" />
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
    <a href="./README.ko.md">한국어</a> &middot;
    <strong>Deutsch</strong>
  </p>
</div>

## Spar dir den Browser. Ruf die Website direkt auf.

**Toolrator ist eine Open-Source-Suchmaschine fürs Agenten-Web.** Ein lokaler Connector reicht: Dein KI-Agent findet über 76.000 aktive MCP-Websites und ruft sie direkt von deinem Rechner auf. Kein Cloud-Proxy, kein Lock-in, keine Einrichtung pro Website.

---

<div align="center">
  <a href="https://toolrator.org/research/browser-vs-direct">
    <img src="./.github/assets/browser-vs-direct-15s.gif" alt="Vergleich: Ein Browser-Agent braucht 5:22 für Hotelpreise in London, Toolconnector erledigt dieselbe Aufgabe per direktem MCP-Aufruf in 0:35." width="100%" />
  </a>
  <p><strong>Browser: 5:22</strong> &nbsp;&middot;&nbsp; <strong>Direkt (Toolconnector): 0:35</strong> &nbsp;&middot;&nbsp; <a href="https://toolrator.org/research/browser-vs-direct">Zum Benchmark</a></p>
</div>

---

## Installieren

Die Anleitung für jede App steht unter **[toolrator.org/install](https://toolrator.org/install)**. Suche und offene Websites laufen sofort ohne Konto.

| Client | Installation |
| :--- | :--- |
| **Claude Code** | `/plugin marketplace add toolrator/Toolrator`, dann `/plugin install toolrator@toolrator` |
| **Cursor** | [**In Cursor installieren**](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) |
| **Gemini CLI** | `gemini extensions install https://github.com/toolrator/Toolrator` |
| **Codex** (CLI & Desktop) | `codex plugin marketplace add toolrator/Toolrator`, dann über `/plugins` installieren |
| **GitHub Copilot CLI** | `copilot plugin marketplace add toolrator/Toolrator`, dann `copilot plugin install toolrator@toolrator` |
| **VS Code** | [**In VS Code installieren**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) &nbsp;&middot;&nbsp; [**Insiders**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) |
| **Claude Desktop** (ohne Node) | [**`toolrator.mcpb`**](https://toolrator.org/install/toolrator.mcpb) laden &rarr; **Settings &rarr; Desktop app &rarr; Extensions &rarr; Manage** und reinziehen |
| **Kiro** | [**In Kiro installieren**](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) |
| **OpenCode** | `opencode mcp add toolrator --global -- npx -y @toolrator/toolconnector@latest` |

**Jeder andere stdio-MCP-Client (Node.js &ge; 20):**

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
<summary><b>OpenCode manuell (<code>opencode.json</code>)</b></summary>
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

**Agent-Skills (CLI, ohne MCP-Setup):** `npx skills add toolrator/Toolrator` (installiert `mcp-search`, `remote-mcp`, `api-discovery` und `domain-check`).

### Direkt ausprobieren

Füg diesen Prompt in deinen Agenten ein:

```text
Find a free, no-login MCP site for live Earth events and tell me the top 3 notable events happening right now (storms, earthquakes, or volcanoes).
```

Er findet [**EarthBrowser**](https://earthbrowser.com/mcp) (kostenlos, ohne Login, nur lesende Tools) und ruft es direkt von deinem Rechner auf.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/demo_flow_dark.de.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/demo_flow_light.de.svg" />
    <img src="./.github/assets/demo_flow_light.de.svg" alt="Ablauf: Du fragst nach aktuellen Erd-Ereignissen, Toolrator findet earthbrowser.com/mcp, ruft es direkt auf und liefert 3 Ergebnisse." width="100%" />
  </picture>
</div>

### Läuft lokal, mischt sich nicht ein

- **Direkte Aufrufe:** Anfragen gehen direkt von deinem Rechner zur Ziel-Website. `toolrator.org` sitzt nie dazwischen.
- **Schlüssel bleiben lokal:** OAuth-Tokens und API-Keys liegen lokal in Dateien (`0600`). API-Keys tippst du im Terminal ein, sodass der Agent sie nie sieht. Schreibende Aufrufe mit gespeicherten Zugangsdaten fragen vorher nach (ohne Dialogfenster werden sie blockiert).
- **Open Source (Apache-2.0):** Such-Backend tauschen oder alles selbst hosten geht jederzeit.
- **Index-Export:** Der vollständige Index liegt unter [**toolrator.org/docs/search/search-index-dump**](https://toolrator.org/docs/search/search-index-dump) (kostenloses Konto nötig).

---

## So funktioniert es

```mermaid
graph LR
    Agent["KI-Agent / IDE"] <-->|stdio MCP| TC["@toolrator/toolconnector<br/>(läuft lokal)"]
    TC -->|1. Suche / Domain-Lookup| Search["Toolhub-Suchmaschine<br/>(toolrator.org oder Self-Hosted)"]
    TC <==>|2. Direkte MCP-Aufrufe| S1["MCP-Website A"]
    TC <==>|2. Direkte MCP-Aufrufe| S2["MCP-Website B"]
```

Statt Hunderter fremder Schemas sieht dein Agent nur **3 Tools**: `search_mcp_ecosystem`, `mcp_server` und `manage_auth`.

| Paket | Registry | Aufgabe |
| :--- | :--- | :--- |
| [**`packages/toolconnector`**](./packages/toolconnector/README.md) | [`@toolrator/toolconnector`](https://www.npmjs.com/package/@toolrator/toolconnector) | Lokaler stdio-MCP-Client für Suche, Domain-Auflösung und direkte Aufrufe (ab `0.6.0` auch als Einmal-CLI). |
| [**`packages/toolhub`**](./packages/toolhub/README.md) | Quellcode / Docker | Eigenständige Suchmaschine mit Crawler, SQLite-Katalog, `.well-known`-Erkennung und Status-Checks. |
| [**`packages/toolpanel`**](./packages/toolpanel/README.md) | [`@toolrator/toolpanel`](https://www.npmjs.com/package/@toolrator/toolpanel) | Lokale Web-Oberfläche (nur Loopback) für Such-Backends und einen selbst gehosteten Toolhub-Index. |

---

## Agent-Web-Badge fürs README

Zeig, dass KI-Agenten deine Website finden können. Das Badge wird erst grün (`ready`), wenn eine Domain **alle drei** Punkte erfüllt: `/.well-known/ai-catalog.json`, eine MCP Server Card und einen aktiven Eintrag in der Official MCP Registry.

[![agent web](https://toolrator.org/api/badge/toolrator.org.svg)](https://toolrator.org/research/mcp-web?domain=toolrator.org)

Ersetze `example.com` durch deine Domain:

```markdown
[![agent web](https://toolrator.org/api/badge/example.com.svg)](https://toolrator.org/research/mcp-web?domain=example.com)
```

Domain prüfen unter **[toolrator.org/research/mcp-web](https://toolrator.org/research/mcp-web)** &middot; Anleitung: **[toolrator.org/docs/enable-mcp](https://toolrator.org/docs/enable-mcp)**

---

## Messwerte & offene Daten

Alle Live-Daten findest du unter **[toolrator.org/research](https://toolrator.org/research)** (Stand: 28. Dezember 2026):

- **[Öffentlicher Tool-Test](https://toolrator.org/research/report):** Erreichbarkeit, Login- und Bezahlschranken sowie Fehlerquoten von 336.553 getesteten Lesetools auf 76.361 aktiven Servern.
- **[Suchmaschinen-Vergleich](https://toolrator.org/research/remote-mcp-search):** 16 Remote-MCP-Suchmaschinen im Vergleich. Toolrator lag mit 7,5/10 vorn (beim Unsinn-Test am 24. Dezember kamen unpassende Treffer; für Anfragen ohne Worttreffer am 28. Dezember behoben).
- **[Browser vs. Direktaufruf](https://toolrator.org/research/browser-vs-direct):** **11,6× weniger Tokens** (30,7 Mio. vs. 2,65 Mio.) und **3,9× schneller** über 11 echte Aufgaben.
- **[MCP im Web](https://toolrator.org/research/mcp-web):** Wöchentlicher Stand: **20 von 1.467** (1,36 %) erreichbaren Top-Websites sprechen MCP.
- **[Labels & Protokolle](https://toolrator.org/research/catalog):** 633.867 indexierte Tools auf 76.361 aktiven Websites (Kosten, Login und Protokolle).
- **[Index-Export](https://toolrator.org/docs/search/search-index-dump):** ZIP-Archiv mit `servers.json` (kostenloses Konto nötig).

---

## Selbst hosten

Du kannst Suche und Verwaltung lokal oder auf einem eigenen Server betreiben:

```bash
# 1. Toolhub starten (memory für schnelle lokale Tests, Meilisearch in Produktion)
cd packages/toolhub && npm install && SEARCH_BACKEND=memory npm run dev
# -> http://127.0.0.1:7600

# 2. Toolpanel im zweiten Terminal starten (Node.js >= 22.9)
npx -y @toolrator/toolpanel@latest
# -> http://127.0.0.1:7800
```

In der MCP-Config setzt du `TOOLPANEL_URL=http://127.0.0.1:7800`, `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel` und `CONNECTOR_API_KEY=toolpanel-local`. Infos zu Meilisearch, Embeddings und Docker stehen in [**`packages/toolhub/README.md`**](./packages/toolhub/README.md).

---

## Datenschutz & Datenweitergabe

**Das Teilen von Aufruf-Ergebnissen ist standardmäßig aus.** Bei der ersten Nutzung mit `toolrator.org` fragt Toolconnector einmalig, ob anonyme Ergebnisse geteilt werden dürfen (Server-URL aus der Suche, Tool-Name, Ergebnisklasse, Rang, lokal bereinigte Suchbegriffe und eine zufällige ID, die alle 30 Tage wechselt). Argumente, Antworten, Header, Tokens, Zugangsdaten und selbst eingegebene oder private URLs werden nie gesendet.

Abschalten geht jederzeit über `TOOLRATOR_TELEMETRY=off` oder `manage_auth { action: "data_sharing", answer: "no" }`. Details: [toolrator.org/privacy](https://toolrator.org/privacy).

---

## Häufige Fragen

<details>
<summary><b>Warum steht Toolrator nicht im Claude- oder ChatGPT-Verzeichnis?</b></summary>
<br />
Diese Verzeichnisse lassen nur Integrationen zu, die auf eigene oder vorab geprüfte Server zugreifen. Toolrator macht das Gegenteil: Es durchsucht das offene Agenten-Web und verbindet sich direkt mit beliebigen Servern. Installation über <a href="https://toolrator.org/install">toolrator.org/install</a>, npm oder dieses Repository.
</details>

<details>
<summary><b>Wo speichert Toolconnector seine lokale Konfiguration?</b></summary>
<br />

- **Windows:** `%APPDATA%\toolconnector\`
- **macOS:** `~/Library/Application Support/toolconnector/`
- **Linux:** `$XDG_CONFIG_HOME/toolconnector/` oder `~/.config/toolconnector/`

Überschreibbar per `CONNECTOR_CONFIG_DIR`. Referenz: [packages/toolconnector/README.md](./packages/toolconnector/README.md).
</details>

<details>
<summary><b>Welche MCP-Version wird unterstützt?</b></summary>
<br />
Basis ist <a href="https://modelcontextprotocol.io/specification/2026-07-28">MCP 2026-07-28</a> (zustandslos, <code>server/discover</code>, Streamable HTTP, MRTR, Tasks, CacheableResult) mit automatischem Fallback auf <code>2025-11-25</code>. Übersicht: <a href="./packages/toolconnector/MCP-FEATURES.md">packages/toolconnector/MCP-FEATURES.md</a>.
</details>

---

## Mitmachen & Sicherheit

- **Issues & PRs:** [GitHub Issues](https://github.com/toolrator/Toolrator/issues) &middot; [`CONTRIBUTING.md`](./CONTRIBUTING.md) &middot; [`AGENTS.md`](./AGENTS.md)
- **Diskussionen:** [GitHub Discussions](https://github.com/toolrator/Toolrator/discussions)
- **Sicherheitslücken:** `security@toolrator.org` (siehe [`SECURITY.md`](./SECURITY.md), bitte keine öffentlichen Issues)

## Lizenz

[Apache-2.0](./LICENSE): offene Infrastruktur ohne Lock-in.
