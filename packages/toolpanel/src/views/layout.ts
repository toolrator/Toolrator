import { icons, renderBrandMark } from "./brand.js";

export type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;

export const escapeHtml = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const escapeAttr = escapeHtml;

// Compact relative-time formatter used across pages.
export function relTimeAgo(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms)) return "never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

export interface ToolconnectorSummary {
  pillClass: "status-ok" | "status-warn" | "status-muted" | "status-bad";
  shortState: string;
  label: string;
  sub: string;
}

export function summarizeToolconnector(args: {
  state: "fresh" | "recent" | "failed" | "never";
  lastVerifyKeyAt?: number;
  lastErrorAt?: number;
  lastErrorReason?: string;
  verifyKeyCount?: number;
  firstSeenAt?: number;
  bearerPrefix?: string;
}): ToolconnectorSummary {
  const t = relTimeAgo(args.lastVerifyKeyAt);
  const tc = relTimeAgo(args.lastErrorAt ?? args.lastVerifyKeyAt);
  switch (args.state) {
    case "fresh":
      return {
        pillClass: "status-ok",
        shortState: "Connected",
        label: `Connected · ${t}${args.bearerPrefix ? ` · #${args.bearerPrefix}` : ""}`,
        sub: `${args.verifyKeyCount ?? 0} check${(args.verifyKeyCount ?? 0) === 1 ? "" : "s"}${args.firstSeenAt ? ` · first seen ${relTimeAgo(args.firstSeenAt)}` : ""}`,
      };
    case "recent":
      return {
        pillClass: "status-warn",
        shortState: "Idle",
        label: `Last seen ${t}${args.bearerPrefix ? ` · #${args.bearerPrefix}` : ""}`,
        sub: "Idle between connector boots.",
      };
    case "failed":
      return {
        pillClass: "status-bad",
        shortState: "Auth error",
        label: `Verify failed · ${tc}${args.lastErrorReason ? ` · ${args.lastErrorReason}` : ""}`,
        sub: "Pass any non-empty CONNECTOR_API_KEY in your MCP client config.",
      };
    case "never":
    default:
      return {
        pillClass: "status-muted",
        shortState: "Waiting",
        label: "No connector seen yet",
        sub: "Start toolconnector with TOOLPANEL_URL & CONNECTOR_API_KEY.",
      };
  }
}

export interface GlobalStatus {
  searchEngine: {
    reachable: boolean;
    backend?: string | null;
    documentCount?: number | null;
    baseUrl: string;
  };
  toolconnector: ToolconnectorSummary | null;
}

export interface LayoutOptions {
  title: string;
  active?: "landing" | "toolconnector" | "search" | "search-admin";
  deckTitle: string;
  deckSubtitle: string;
  deckMeta?: string;
  deckActions?: string;
  body: string;
  globalStatus?: GlobalStatus;
}

function renderRailStatus(s: GlobalStatus | undefined): string {
  if (!s) return "";
  const se = s.searchEngine;
  const seDot = se.reachable ? "dot-ok" : "dot-bad";
  const seText = se.reachable
    ? `Online${typeof se.documentCount === "number" ? ` · ${se.documentCount}` : ""}`
    : "Offline";

  const tc = s.toolconnector;
  const tcDot =
    tc?.pillClass === "status-ok"
      ? "dot-ok"
      : tc?.pillClass === "status-bad"
        ? "dot-bad"
        : tc?.pillClass === "status-warn"
          ? "dot-warn"
          : "dot-muted";
  const tcText = tc?.shortState ?? "Waiting";

  return `
    <div class="rail-telemetry" data-rail-telemetry>
      <div class="rail-telemetry-head">
        <span>System status</span>
        <button type="button" class="rail-icon-btn" data-status-refresh title="Refresh status" aria-label="Refresh system status">
          ${icons.refresh}
        </button>
      </div>
      <div class="rail-metric">
        <span class="rail-metric-label">Toolhub</span>
        <span class="rail-metric-val" data-rail-se>
          <span class="dot ${seDot}" aria-hidden="true"></span>
          <span>${escapeHtml(seText)}</span>
        </span>
      </div>
      <div class="rail-metric">
        <span class="rail-metric-label">Connector</span>
        <span class="rail-metric-val" data-rail-tc>
          <span class="dot ${tcDot}" aria-hidden="true"></span>
          <span>${escapeHtml(tcText)}</span>
        </span>
      </div>
    </div>`;
}

export const layout = (opts: LayoutOptions): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="description" content="Toolpanel — local control panel for Toolconnector and Toolhub." />
<title>${escapeHtml(opts.title)} · Toolpanel</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<script>
(function(){try{var t=localStorage.getItem("toolpanel-theme");if(t==="dark"||(!t&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)){document.documentElement.setAttribute("data-theme","dark");}if(sessionStorage.getItem("toolpanel-mark-played")){document.documentElement.setAttribute("data-mark-settled","1");}else{sessionStorage.setItem("toolpanel-mark-played","1");}}catch(e){}})();
</script>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" />
<link rel="stylesheet" href="/static/styles.css" />
</head>
<body>
<div class="frame-shell">
  <aside class="rail" id="sidebar" aria-label="Primary">
    <div class="rail-top">
      <a href="/" class="brand-lockup" aria-label="Toolpanel home">
        <span class="brand-tile">${renderBrandMark({ size: 28, intro: true })}</span>
        <span class="brand-word">
          <span>tool</span><i class="brand-bar" aria-hidden="true"></i><span>panel</span>
        </span>
      </a>
      <button type="button" class="nav-toggle" id="nav-toggle" aria-controls="primary-nav" aria-expanded="false" aria-label="Toggle navigation">
        <span class="nav-toggle-bar" aria-hidden="true"></span>
        <span class="nav-toggle-bar" aria-hidden="true"></span>
        <span class="nav-toggle-bar" aria-hidden="true"></span>
      </button>
    </div>

    <nav class="rail-nav" id="primary-nav">
      <a href="/" class="rail-link ${opts.active === "landing" ? "is-active" : ""}">
        ${icons.home}<span>Overview</span>
      </a>
      <a href="/panel/toolconnector" class="rail-link ${opts.active === "toolconnector" ? "is-active" : ""}">
        ${icons.plug}<span>Toolconnector</span>
      </a>
      <a href="/panel/search" class="rail-link ${opts.active === "search" ? "is-active" : ""}">
        ${icons.search}<span>Toolhub Search</span>
      </a>
      <a href="/panel/search/admin" class="rail-link ${opts.active === "search-admin" ? "is-active" : ""}">
        ${icons.database}<span>Index Admin</span>
      </a>
    </nav>

    <div class="rail-foot">
      ${renderRailStatus(opts.globalStatus)}
      <div class="rail-controls">
        <button type="button" class="theme-toggle" data-theme-toggle aria-label="Switch color theme">
          <span class="theme-icon theme-icon-sun">${icons.sun}</span>
          <span class="theme-icon theme-icon-moon">${icons.moon}</span>
          <span class="theme-label" data-theme-label>Theme</span>
        </button>
        <span class="rail-local-tag" title="Unauthenticated local control panel">127.0.0.1</span>
      </div>
    </div>
  </aside>

  <div class="stage">
    <header class="page-deck">
      <div class="page-deck-copy">
        <h1 class="deck-title">${escapeHtml(opts.deckTitle)}</h1>
        <p class="deck-sub">${opts.deckSubtitle}</p>
        ${opts.deckMeta ? `<div class="deck-meta">${opts.deckMeta}</div>` : ""}
        ${opts.deckActions ? `<div class="deck-actions">${opts.deckActions}</div>` : ""}
      </div>
      <div class="deck-art" aria-hidden="true">
        ${renderBrandMark({ className: "deck-watermark", intro: false })}
      </div>
    </header>

    <main class="sheet">
      <div class="sheet-inner">
${opts.body}
      </div>
    </main>
  </div>
</div>

<!-- Shared slide-over inspector drawer (used by Search & Index Admin) -->
<div class="drawer-backdrop" data-drawer-backdrop hidden></div>
<aside class="inspector-drawer" data-inspector-drawer aria-hidden="true" aria-label="Server inspector">
  <header class="inspector-head">
    <div class="inspector-head-copy">
      <span class="inspector-eyebrow">Server inspector</span>
      <h2 class="inspector-title" data-inspector-title>—</h2>
      <code class="inspector-mcp-name" data-inspector-mcp></code>
    </div>
    <button type="button" class="icon-btn icon-btn-dark" data-inspector-close aria-label="Close inspector">
      ${icons.x}
    </button>
  </header>
  <div class="inspector-body" data-inspector-body></div>
</aside>

<!-- Shared confirm modal (replaces native window.confirm) -->
<dialog class="confirm-dialog" data-confirm-dialog>
  <div class="confirm-body">
    <h3 class="confirm-title" data-confirm-title>Confirm action</h3>
    <p class="confirm-desc" data-confirm-desc></p>
    <div class="confirm-actions">
      <button type="button" class="btn btn-secondary" data-confirm-cancel>Cancel</button>
      <button type="button" class="btn btn-danger" data-confirm-ok>Confirm</button>
    </div>
  </div>
</dialog>

<!-- Live toast region -->
<div class="toast-stack" data-toast-stack aria-live="polite" aria-atomic="true"></div>

<script src="/static/app.js" defer></script>
</body>
</html>`;
