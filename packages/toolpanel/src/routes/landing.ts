import { Hono } from "hono";
import { config } from "../config.js";
import { buildGlobalStatus } from "../globalStatus.js";
import { enginesForConnector, hasCustomEnginesFile } from "../storage.js";
import { upstreamHealth } from "../lib/http.js";
import { getWhoami } from "../whoami.js";
import { icons } from "../views/brand.js";
import { escapeHtml as escape, layout, relTimeAgo } from "../views/layout.js";

export const landing = new Hono();

function copyField(label: string, value: string): string {
  const safe = escape(value);
  return `
    <div class="copy-field">
      <div class="copy-field-head">
        <span class="copy-field-label">${escape(label)}</span>
        <button type="button" class="copy-btn" data-copy-btn="${safe}" aria-label="Copy ${escape(label)}">
          <span class="copy-btn-icon copy-btn-copy">${icons.copy}</span>
          <span class="copy-btn-icon copy-btn-check">${icons.check}</span>
          <span data-copy-label>Copy</span>
        </button>
      </div>
      <div class="copy-field-box">
        <span class="copy-field-accent" aria-hidden="true"></span>
        <code class="copy-field-value">${safe}</code>
      </div>
    </div>`;
}

landing.get("/", async (c) => {
  const [effectiveEngines, whoami, health, globalStatus] = await Promise.all([
    enginesForConnector(),
    getWhoami(),
    upstreamHealth(),
    buildGlobalStatus(),
  ]);

  const usingDefault = !hasCustomEnginesFile();
  const enabledCount = effectiveEngines.filter((e) => e.enabled !== false).length;
  const displayKey = config.apiKey.trim() || "toolpanel-local";

  const tcChip = (() => {
    switch (whoami.state) {
      case "fresh":
        return `<span class="chip chip-ok"><span class="dot dot-ok"></span>Connector connected · ${escape(relTimeAgo(whoami.lastVerifyKeyAt))}</span>`;
      case "recent":
        return `<span class="chip chip-warn"><span class="dot dot-warn"></span>Connector idle · ${escape(relTimeAgo(whoami.lastVerifyKeyAt))}</span>`;
      case "failed":
        return `<span class="chip chip-bad"><span class="dot dot-bad"></span>Connector auth failed</span>`;
      default:
        return `<span class="chip chip-neutral"><span class="dot dot-muted"></span>Waiting for connector</span>`;
    }
  })();

  const seChip = health.ok
    ? `<span class="chip chip-ok"><span class="dot dot-ok"></span>Toolhub online${health.backend ? ` · ${escape(health.backend)}` : ""}${typeof health.documentCount === "number" ? ` · ${health.documentCount} server${health.documentCount === 1 ? "" : "s"}` : ""}</span>`
    : `<span class="chip chip-bad"><span class="dot dot-bad"></span>Toolhub unreachable</span>`;

  const mcpSnippetStrict = JSON.stringify(
    {
      mcpServers: {
        toolconnector: {
          command: "npx",
          args: ["-y", "@toolrator/toolconnector@latest"],
          env: {
            TOOLPANEL_URL: config.publicUrl,
            CONNECTOR_SEARCH_CONFIG_MODE: "toolpanel",
            CONNECTOR_API_KEY: displayKey,
          },
        },
      },
    },
    null,
    2,
  );

  const mcpSnippetAuto = JSON.stringify(
    {
      mcpServers: {
        toolconnector: {
          command: "npx",
          args: ["-y", "@toolrator/toolconnector@latest"],
          env: {
            TOOLPANEL_URL: config.publicUrl,
            CONNECTOR_SEARCH_CONFIG_MODE: "auto",
            CONNECTOR_API_KEY: displayKey,
          },
        },
      },
    },
    null,
    2,
  );

  const body = `
    <section class="section-grid">
      <article class="workspace-row">
        <div class="workspace-row-head">
          <div class="workspace-row-title">
            <span class="ring-badge ${whoami.state === "fresh" ? "is-ok" : ""}" aria-hidden="true">${icons.plug}</span>
            <div>
              <h2>Toolconnector</h2>
              <p class="muted">Discovery config &amp; search engine routing served to your local MCP client.</p>
            </div>
          </div>
          <span class="pill-status ${whoami.state === "fresh" ? "is-ok" : whoami.state === "failed" ? "is-bad" : whoami.state === "recent" ? "is-warn" : "is-neutral"}">
            ${whoami.state === "fresh" ? "Connected" : whoami.state === "failed" ? "Auth error" : whoami.state === "recent" ? "Idle" : "Waiting"}
          </span>
        </div>

        <dl class="meta-strip">
          <div>
            <dt>Active engines</dt>
            <dd><strong>${enabledCount}</strong> ${usingDefault ? '<span class="muted">(built-in default)</span>' : '<span class="muted">(custom saved)</span>'}</dd>
          </div>
          <div>
            <dt>Last verify-key</dt>
            <dd>${whoami.lastVerifyKeyAt ? escape(relTimeAgo(whoami.lastVerifyKeyAt)) : "Never"}${whoami.bearerPrefix ? ` <code>#${escape(whoami.bearerPrefix)}</code>` : ""}</dd>
          </div>
          <div>
            <dt>Auto-pull calls</dt>
            <dd>${whoami.verifyKeyCount ?? 0} recorded</dd>
          </div>
        </dl>

        <div class="workspace-row-actions">
          <a href="/panel/toolconnector" class="btn btn-secondary">
            Configure engines ${icons.arrowRight}
          </a>
        </div>
      </article>

      <article class="workspace-row">
        <div class="workspace-row-head">
          <div class="workspace-row-title">
            <span class="ring-badge ${health.ok ? "is-ok" : "is-bad"}" aria-hidden="true">${icons.database}</span>
            <div>
              <h2>Toolhub</h2>
              <p class="muted">Local hybrid search index for MCP servers, tools, and access labels.</p>
            </div>
          </div>
          <span class="pill-status ${health.ok ? "is-ok" : "is-bad"}">
            ${health.ok ? "Online" : "Offline"}
          </span>
        </div>

        <dl class="meta-strip">
          <div>
            <dt>Endpoint</dt>
            <dd><code>${escape(config.searchEngineBaseUrl)}</code></dd>
          </div>
          <div>
            <dt>Backend</dt>
            <dd>${health.ok ? escape(health.backend ?? "ok") : '<span class="muted">Unreachable</span>'}</dd>
          </div>
          <div>
            <dt>Indexed servers</dt>
            <dd>${health.ok && typeof health.documentCount === "number" ? `<strong>${health.documentCount}</strong>` : '<span class="muted">—</span>'}</dd>
          </div>
        </dl>

        ${!health.ok ? `
          <div class="notice notice-warn">
            <strong>Toolhub is not reachable at <code>${escape(config.searchEngineBaseUrl)}/health</code>.</strong>
            Start it with <code>cd packages/toolhub &amp;&amp; SEARCH_BACKEND=memory npm run dev</code> or check <code>SEARCH_ENGINE_BASE_URL</code>.
          </div>` : ""}

        <div class="workspace-row-actions">
          <a href="/panel/search" class="btn btn-secondary">
            Open search ${icons.arrowRight}
          </a>
          <a href="/panel/search/admin" class="btn btn-ghost">
            Manage index
          </a>
        </div>
      </article>
    </section>

    <section class="instrument-panel" aria-label="Connect your MCP client">
      <div class="instrument-head">
        <div>
          <span class="instrument-eyebrow">Quick connect</span>
          <h2 class="instrument-title">Wire Toolconnector to this panel</h2>
          <p class="instrument-sub">
            Paste this into Claude Desktop, Cursor, or any MCP client config. Open mode accepts any non-empty <code>CONNECTOR_API_KEY</code> so the connector pulls your engines automatically on boot.
          </p>
        </div>
        <div class="segmented" role="tablist" aria-label="Connection mode" data-snippet-tabs>
          <button type="button" class="segmented-btn is-active" role="tab" aria-selected="true" data-snippet-mode="toolpanel">Strict (toolpanel)</button>
          <button type="button" class="segmented-btn" role="tab" aria-selected="false" data-snippet-mode="auto">Auto-prefer</button>
        </div>
      </div>

      <div class="instrument-grid">
        <div class="snippet-wrap">
          <div class="snippet-bar">
            <span class="snippet-filename">mcp-client-config.json</span>
            <button type="button" class="copy-btn" data-copy-target="#mcp-client-snippet" aria-label="Copy MCP client JSON">
              <span class="copy-btn-icon copy-btn-copy">${icons.copy}</span>
              <span class="copy-btn-icon copy-btn-check">${icons.check}</span>
              <span data-copy-label>Copy JSON</span>
            </button>
          </div>
          <pre class="instrument-pre"><code id="mcp-client-snippet" data-snippet-strict="${escape(mcpSnippetStrict)}" data-snippet-auto="${escape(mcpSnippetAuto)}">${escape(mcpSnippetStrict)}</code></pre>
        </div>

        <div class="instrument-fields">
          ${copyField("TOOLPANEL_URL", config.publicUrl)}
          ${copyField("Liveness probe", `${config.publicUrl}/.well-known/toolpanel-alive`)}
          ${copyField("Canonical search schema", `${config.publicUrl}/api/search/schema`)}
          <p class="instrument-note">
            Local-only by design — Toolpanel has no authentication and binds to <code>${escape(config.host)}</code>. Keep it on loopback.
          </p>
        </div>
      </div>
    </section>
  `;

  return c.html(
    layout({
      title: "Overview",
      active: "landing",
      deckTitle: "Local control panel",
      deckSubtitle:
        "Manage search engines for Toolconnector and inspect your self-hosted Toolhub catalog from one local surface.",
      deckMeta: `${seChip}${tcChip}`,
      deckActions: `
        <a href="/panel/toolconnector" class="btn btn-primary">
          <span class="socket" aria-hidden="true">${icons.plug}</span>
          Configure engines
        </a>
        <a href="/panel/search" class="btn btn-deck-secondary">Search Toolhub</a>
      `,
      body,
      globalStatus,
    }),
  );
});
