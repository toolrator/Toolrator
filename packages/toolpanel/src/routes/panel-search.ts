import { Hono } from "hono";
import { config } from "../config.js";
import { buildGlobalStatus } from "../globalStatus.js";
import { upstreamHealth } from "../lib/http.js";
import { icons } from "../views/brand.js";
import { escapeHtml, layout } from "../views/layout.js";

export const panelSearch = new Hono();

panelSearch.get("/panel/search", async (c) => {
  const [health, globalStatus] = await Promise.all([upstreamHealth(), buildGlobalStatus()]);
  const baseUrl = escapeHtml(config.searchEngineBaseUrl);

  const healthChip = health.ok
    ? `<span class="chip chip-ok" data-search-health-pill><span class="dot dot-ok"></span>Toolhub online${health.backend ? ` · ${escapeHtml(health.backend)}` : ""}${typeof health.documentCount === "number" ? ` · ${health.documentCount} site${health.documentCount === 1 ? "" : "s"}` : ""}</span>`
    : `<span class="chip chip-bad" data-search-health-pill><span class="dot dot-bad"></span>Toolhub unreachable at ${baseUrl}</span>`;

  const body = `
    <section class="sheet-section">
      <form class="search-composer" data-search-form>
        <div class="search-primary-row">
          <div class="search-input-wrap">
            <span class="search-input-icon" aria-hidden="true">${icons.search}</span>
            <input
              name="q"
              type="search"
              class="search-input"
              placeholder="Search indexed sites or capabilities — e.g. weather forecast, github pull requests…"
              autocomplete="off"
              aria-label="Search query"
              required
            />
          </div>
          <button class="btn btn-primary" type="submit">
            <span class="socket" aria-hidden="true">${icons.search}</span>
            Search
          </button>
        </div>

        <div class="search-controls-row">
          <div class="filter-toggles" role="group" aria-label="Agent access filters">
            <label class="toggle-chip">
              <input type="checkbox" name="no_login" />
              <span>No login</span>
            </label>
            <label class="toggle-chip">
              <input type="checkbox" name="exclude_paid" />
              <span>Exclude paid</span>
            </label>
            <label class="toggle-chip">
              <input type="checkbox" name="exclude_unhealthy" />
              <span>Healthy only</span>
            </label>
          </div>

          <div class="search-meta-fields">
            <label class="inline-field">
              <span>Tags</span>
              <input name="tags" type="text" placeholder="code, dev" />
            </label>
            <label class="inline-field">
              <span>Provider</span>
              <input name="provider" type="text" placeholder="acme" />
            </label>
            <label class="inline-field inline-field-sm">
              <span>Limit</span>
              <input name="limit" type="number" min="1" max="100" value="20" />
            </label>
          </div>
        </div>
      </form>

      <div class="facets" data-facets aria-label="Available facets"></div>
    </section>

    <section class="sheet-section">
      <div class="results-header">
        <h2>Results</h2>
        <div class="results-meta muted" data-results-meta></div>
      </div>

      <div class="results" data-results aria-live="polite" aria-busy="false">
        <div class="empty-prompt">
          <p>Run a search query to inspect what Toolhub returns to AI agents.</p>
          <p class="muted">Click any indexed site to open the inspector with its live <code>base_url</code>, tools, and Toolhub <code>/explain</code> findings.</p>
        </div>
      </div>

      <div class="pagination" data-pagination hidden></div>
    </section>
  `;

  return c.html(
    layout({
      title: "Toolhub Search",
      active: "search",
      deckTitle: "Toolhub Search",
      deckSubtitle: `Run hybrid server &amp; tool queries against <code>${baseUrl}</code> with the same filters AI agents use.`,
      deckMeta: healthChip,
      deckActions: `<a href="/panel/search/admin" class="btn btn-deck-secondary">Manage index</a>`,
      body,
      globalStatus,
    }),
  );
});
