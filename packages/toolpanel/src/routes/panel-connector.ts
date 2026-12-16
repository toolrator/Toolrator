import { Hono } from "hono";
import { config } from "../config.js";
import { buildGlobalStatus } from "../globalStatus.js";
import { defaultEngine, hasCustomEnginesFile, readSearchEngines } from "../storage.js";
import { getWhoami } from "../whoami.js";
import { CANONICAL_SCHEMA } from "./search.js";
import { icons } from "../views/brand.js";
import { escapeHtml as escape, layout, relTimeAgo } from "../views/layout.js";

export const panelConnector = new Hono();

panelConnector.get("/panel/toolconnector", async (c) => {
  const [engines, whoami, globalStatus] = await Promise.all([
    readSearchEngines(),
    getWhoami(),
    buildGlobalStatus(),
  ]);

  const usingDefault = !hasCustomEnginesFile();
  const builtinDefault = defaultEngine();
  const enginesJson = escape(JSON.stringify(engines));
  const defaultJson = escape(JSON.stringify(builtinDefault));
  const schemaJson = escape(JSON.stringify(CANONICAL_SCHEMA, null, 2));
  const schemaUrl = `${config.publicUrl}/api/search/schema`;

  const stateChip = (() => {
    switch (whoami.state) {
      case "fresh":
        return `<span class="chip chip-ok"><span class="dot dot-ok"></span>Connected · ${escape(relTimeAgo(whoami.lastVerifyKeyAt))}</span>`;
      case "recent":
        return `<span class="chip chip-warn"><span class="dot dot-warn"></span>Idle · last seen ${escape(relTimeAgo(whoami.lastVerifyKeyAt))}</span>`;
      case "failed":
        return `<span class="chip chip-bad"><span class="dot dot-bad"></span>Verify failed · ${escape(relTimeAgo(whoami.lastErrorAt ?? whoami.lastVerifyKeyAt))}</span>`;
      default:
        return `<span class="chip chip-neutral"><span class="dot dot-muted"></span>No connector seen yet</span>`;
    }
  })();

  const modeChip = usingDefault
    ? `<span class="chip chip-info">Serving built-in default engine</span>`
    : `<span class="chip chip-neutral">${engines.length} custom engine${engines.length === 1 ? "" : "s"} saved</span>`;

  const body = `
    <section class="sheet-section">
      <div class="section-head">
        <div>
          <h2>Search engines</h2>
          <p class="muted">
            Served to <code>toolconnector</code> at <code>GET /api/connector/config/auto</code> and persisted in <code>toolpanel-config/search-engines.json</code>.
          </p>
        </div>
        <div class="action-bar">
          <button type="button" class="btn btn-secondary btn-sm" data-engine-preset="local-toolhub">+ Local Toolhub</button>
          <button type="button" class="btn btn-secondary btn-sm" data-engine-preset="mcp-http">+ MCP HTTP</button>
          <button type="button" class="btn btn-secondary btn-sm" data-engine-add>+ Custom</button>
          <button type="button" class="btn btn-primary btn-sm" data-engine-save>Save changes</button>
        </div>
      </div>

      <div class="default-banner ${usingDefault ? "" : "is-hidden"}" data-default-banner>
        <div class="default-banner-copy">
          <strong>Using built-in default engine</strong>
          <p class="muted">
            No custom <code>search-engines.json</code> is saved yet, so Toolconnector automatically receives <code>${escape(builtinDefault.id)}</code> pointing at this Toolpanel (<code>${escape(config.publicUrl)}</code>). Add engines below to customize, or keep the default.
          </p>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-engine-adopt-default>Customize default</button>
      </div>

      <div class="custom-banner ${usingDefault ? "is-hidden" : ""}" data-custom-banner>
        <span class="muted">Serving custom list from <code>search-engines.json</code>.</span>
        <button type="button" class="btn btn-ghost btn-sm" data-engine-reset>Revert to built-in default</button>
      </div>

      <div class="form-msg" data-engine-msg role="status" aria-live="polite"></div>

      <div
        id="engines-list"
        class="engines-list"
        data-engines="${enginesJson}"
        data-default-engine="${defaultJson}"
        data-using-default="${usingDefault ? "1" : "0"}"
        data-public-url="${escape(config.publicUrl)}"
        data-toolhub-url="${escape(config.searchEngineBaseUrl)}"
      ></div>
    </section>

    <section class="sheet-section">
      <div class="section-head">
        <div>
          <h2>Connector telemetry</h2>
          <p class="muted">
            Local open mode accepts any non-empty <code>CONNECTOR_API_KEY</code> bearer token on <code>/api/auth/verify-key</code> and <code>/api/connector/config/auto</code>.
          </p>
        </div>
      </div>

      <dl class="telemetry-grid">
        <div class="telemetry-cell">
          <dt>Verify-key checks</dt>
          <dd data-auth-verkey-count>${whoami.verifyKeyCount ?? 0}</dd>
        </div>
        <div class="telemetry-cell">
          <dt>Last verify-key</dt>
          <dd>${whoami.lastVerifyKeyAt ? `${escape(relTimeAgo(whoami.lastVerifyKeyAt))}` : "—"}</dd>
        </div>
        <div class="telemetry-cell">
          <dt>Last auto-pull</dt>
          <dd>${whoami.lastAutoPullAt ? `${escape(relTimeAgo(whoami.lastAutoPullAt))} (${whoami.lastEngineCount ?? 0} engines)` : "—"}</dd>
        </div>
        <div class="telemetry-cell">
          <dt>Key fingerprint</dt>
          <dd>${whoami.bearerPrefix ? `<code>#${escape(whoami.bearerPrefix)}</code>` : "—"}</dd>
        </div>
        <div class="telemetry-cell">
          <dt>Panel env key</dt>
          <dd>${config.apiKey.trim() ? "<code>CONNECTOR_API_KEY</code> set" : "Open mode (any bearer)"}</dd>
        </div>
        <div class="telemetry-cell">
          <dt>First seen</dt>
          <dd>${whoami.firstSeenAt ? escape(relTimeAgo(whoami.firstSeenAt)) : "—"}</dd>
        </div>
      </dl>
      ${whoami.lastErrorReason ? `<div class="notice notice-err">Last error (${whoami.lastErrorAt ? escape(relTimeAgo(whoami.lastErrorAt)) : "unknown"}): <code>${escape(whoami.lastErrorReason)}</code></div>` : ""}
    </section>

    <details class="instrument-disclosure">
      <summary class="instrument-disclosure-summary">
        <span>Reference: canonical search schema (<code>schemaUrl</code>)</span>
        <span class="disclosure-chevron" aria-hidden="true">▾</span>
      </summary>
      <div class="instrument-disclosure-body">
        <div class="copy-field">
          <div class="copy-field-head">
            <span class="copy-field-label">Built-in schemaUrl (must be a full URL)</span>
            <button type="button" class="copy-btn" data-copy-btn="${escape(schemaUrl)}" aria-label="Copy schema URL">
              <span class="copy-btn-icon copy-btn-copy">${icons.copy}</span>
              <span class="copy-btn-icon copy-btn-check">${icons.check}</span>
              <span data-copy-label>Copy</span>
            </button>
          </div>
          <div class="copy-field-box">
            <span class="copy-field-accent" aria-hidden="true"></span>
            <code class="copy-field-value">${escape(schemaUrl)}</code>
          </div>
        </div>
        <pre class="instrument-pre"><code>${schemaJson}</code></pre>
      </div>
    </details>
  `;

  return c.html(
    layout({
      title: "Toolconnector",
      active: "toolconnector",
      deckTitle: "Toolconnector",
      deckSubtitle:
        "Configure the search engines your local AI agent queries at boot, test live reachability, and inspect connector check-ins.",
      deckMeta: `${stateChip}${modeChip}`,
      deckActions: `
        <button type="button" class="btn btn-primary" data-engine-save-top>
          <span class="socket" aria-hidden="true">${icons.check}</span>
          Save configuration
        </button>
      `,
      body,
      globalStatus,
    }),
  );
});
