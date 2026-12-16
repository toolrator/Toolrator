import { Hono } from "hono";
import { config } from "../config.js";
import { buildGlobalStatus } from "../globalStatus.js";
import { upstreamHealth } from "../lib/http.js";
import { icons } from "../views/brand.js";
import { escapeHtml, layout } from "../views/layout.js";

export const panelSearchAdmin = new Hono();

panelSearchAdmin.get("/panel/search/admin", async (c) => {
  const [health, globalStatus] = await Promise.all([upstreamHealth(), buildGlobalStatus()]);
  const baseUrl = escapeHtml(config.searchEngineBaseUrl);

  const healthChip = health.ok
    ? `<span class="chip chip-ok"><span class="dot dot-ok"></span>Toolhub online${health.backend ? ` · ${escapeHtml(health.backend)}` : ""}${typeof health.documentCount === "number" ? ` · ${health.documentCount} site${health.documentCount === 1 ? "" : "s"}` : ""}</span>`
    : `<span class="chip chip-bad"><span class="dot dot-bad"></span>Toolhub unreachable at ${baseUrl}</span>`;

  const body = `
    <section class="sheet-section">
      <div class="toolbar">
        <div class="toolbar-left">
          <div class="toolbar-title">
            <h2>Indexed sites</h2>
            <span class="count-pill" data-admin-count>—</span>
          </div>
          <div class="filter-input-wrap">
            <span class="filter-input-icon" aria-hidden="true">${icons.search}</span>
            <input class="admin-filter" type="search" placeholder="Filter by name, URL, tag, operator…" data-admin-filter aria-label="Filter indexed sites" />
          </div>
        </div>
        <div class="action-bar">
          <button type="button" class="btn btn-secondary btn-sm" data-admin-refresh title="Reload indexed sites from Toolhub">
            ${icons.refresh} Refresh
          </button>
          <button type="button" class="btn btn-secondary btn-sm" data-admin-reindex title="Rebuild Toolhub indexes from the current site list">
            Reindex all
          </button>
          <button type="button" class="btn btn-primary btn-sm" data-admin-add>
            ${icons.plus} Add site
          </button>
        </div>
      </div>

      <div class="form-msg" data-admin-msg role="status" aria-live="polite"></div>

      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th class="sortable" data-sort="mcp_name" aria-sort="none" tabindex="0">Site <span class="sort-arrow" aria-hidden="true"></span></th>
              <th class="sortable" data-sort="provider" aria-sort="none" tabindex="0">Operator <span class="sort-arrow" aria-hidden="true"></span></th>
              <th>Auth</th>
              <th>Health</th>
              <th class="sortable" data-sort="tools" aria-sort="none" tabindex="0">Tools <span class="sort-arrow" aria-hidden="true"></span></th>
              <th class="sortable" data-sort="updated_at" aria-sort="none" tabindex="0">Updated <span class="sort-arrow" aria-hidden="true"></span></th>
              <th class="th-actions">Actions</th>
            </tr>
          </thead>
          <tbody id="admin-rows">
            <tr><td colspan="7" class="muted admin-rows-loading">Loading index…</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <dialog class="modal" data-modal>
      <form class="modal-shell" data-admin-form>
        <header class="modal-head">
          <div>
            <span class="modal-eyebrow">Toolhub site document</span>
            <h3 data-modal-title>Add site endpoint</h3>
          </div>
          <button type="button" class="icon-btn icon-btn-dark" data-modal-close aria-label="Close dialog">${icons.x}</button>
        </header>

        <div class="modal-body">
          <input type="hidden" name="__mode" value="add" />
          <input type="hidden" name="__original_name" value="" />

          <div class="probe-banner">
            <label class="field field-grow">
              <span>base_url (direct MCP endpoint)</span>
              <input name="base_url" type="url" placeholder="https://example.com/mcp" autocomplete="off" />
            </label>
            <button type="button" class="btn btn-secondary btn-sm probe-btn" data-admin-probe>
              ${icons.radar} Probe MCP
            </button>
          </div>
          <div class="probe-msg" data-probe-msg role="status" aria-live="polite"></div>

          <div class="form-grid-2">
            <label class="field">
              <span>mcp_name *</span>
              <input name="mcp_name" placeholder="acme/weather-mcp" autocomplete="off" required />
            </label>
            <label class="field">
              <span>display_name *</span>
              <input name="display_name" placeholder="Acme Weather" required />
            </label>
          </div>

          <div class="form-grid-2">
            <label class="field">
              <span>provider</span>
              <input name="provider" placeholder="acme" />
            </label>
            <label class="field">
              <span>tags (comma-separated, max 20)</span>
              <input name="tags" placeholder="weather, forecast, open" />
            </label>
          </div>

          <label class="field">
            <span>description</span>
            <textarea name="description" rows="2" placeholder="What this MCP endpoint does for an AI agent…"></textarea>
          </label>

          <div class="form-grid-3">
            <label class="field">
              <span>protocol_version</span>
              <input name="protocol_version" placeholder="2026-07-28" />
            </label>
            <label class="field">
              <span>auth_status</span>
              <select name="auth_status">
                <option value="">(unset)</option>
                <option value="open">open</option>
                <option value="partial">partial</option>
                <option value="required">required</option>
                <option value="unknown">unknown</option>
              </select>
            </label>
            <label class="field">
              <span>health_status</span>
              <select name="health_status">
                <option value="">(unset)</option>
                <option value="healthy">healthy</option>
                <option value="degraded">degraded</option>
                <option value="unhealthy">unhealthy</option>
                <option value="unreachable">unreachable</option>
                <option value="needs_address">needs_address</option>
                <option value="unknown">unknown</option>
              </select>
            </label>
          </div>

          <div class="form-grid-2">
            <label class="field">
              <span>auth_methods</span>
              <input name="auth_methods" placeholder="oauth2.1, bearer" />
            </label>
            <label class="field">
              <span>updated_at (ISO; default now)</span>
              <input name="updated_at" placeholder="auto" />
            </label>
          </div>

          <div class="form-grid-2">
            <label class="field">
              <span>docs_url</span>
              <input name="docs_url" type="url" placeholder="https://example.com/docs" />
            </label>
            <label class="field">
              <span>homepage_url</span>
              <input name="homepage_url" type="url" placeholder="https://example.com" />
            </label>
          </div>

          <label class="field checkbox-row">
            <input name="verified" type="checkbox" />
            <span>Verified site operator</span>
          </label>

          <div class="field">
            <div class="field-label-row">
              <span>capabilities (JSON, e.g. <code>{"tools": [...]}</code>)</span>
              <button type="button" class="btn-inline-link" data-format-json>Format JSON</button>
            </div>
            <textarea name="capabilities" rows="6" class="mono-area" placeholder='{"tools": [{"name": "get_weather", "description": "Get forecast"}]}'></textarea>
          </div>
        </div>

        <footer class="modal-foot">
          <div class="modal-foot-msg" data-modal-msg role="status" aria-live="polite"></div>
          <div class="modal-foot-actions">
            <button class="btn btn-secondary" type="button" data-modal-close>Cancel</button>
            <button class="btn btn-primary" type="submit" data-admin-submit>Save site</button>
          </div>
        </footer>
      </form>
    </dialog>
  `;

  return c.html(
    layout({
      title: "Index Admin",
      active: "search-admin",
      deckTitle: "Toolhub Index Admin",
      deckSubtitle: `Inspect, crawl, edit, probe, and reindex MCP site endpoints in <code>${baseUrl}</code>.`,
      deckMeta: healthChip,
      deckActions: `
        <button type="button" class="btn btn-primary" data-admin-add-top>
          <span class="socket" aria-hidden="true">${icons.plus}</span>
          Add site
        </button>
      `,
      body,
      globalStatus,
    }),
  );
});
