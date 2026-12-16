// Toolpanel client islands — zero build pipeline, vanilla ES2022.
// Wired via data-* attributes in the server-rendered HTML.

(function () {
  "use strict";

  // ── Core DOM & HTTP helpers ───────────────────────────────────────────────

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const el = (tag, attrs = {}, ...children) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k === "html") n.innerHTML = v;
      else if (k === "dataset") Object.assign(n.dataset, v);
      else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
      else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
      else if (typeof v === "boolean") {
        if (v) n.setAttribute(k, "");
      } else if (v !== null && v !== undefined) {
        n.setAttribute(k, String(v));
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return n;
  };

  const setMsg = (node, text, kind) => {
    if (!node) return;
    node.textContent = text || "";
    node.classList.remove("ok", "err");
    if (kind) node.classList.add(kind);
  };

  async function jget(url) {
    try {
      const r = await fetch(url, { headers: { Accept: "application/json" } });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, data };
    } catch (err) {
      return { status: 0, data: { error: "network_error", message: err?.message || "Network error" } };
    }
  }

  async function jsend(url, body, method = "POST") {
    try {
      const r = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, data };
    } catch (err) {
      return { status: 0, data: { error: "network_error", message: err?.message || "Network error" } };
    }
  }

  async function jdel(url) {
    try {
      const r = await fetch(url, { method: "DELETE", headers: { Accept: "application/json" } });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, data };
    } catch (err) {
      return { status: 0, data: { error: "network_error", message: err?.message || "Network error" } };
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fallback below */
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  // ── Toast notifications ───────────────────────────────────────────────────

  const toastStack = $("[data-toast-stack]");
  function toast(text, kind = "info") {
    if (!toastStack || !text) return;
    const node = el("div", { class: `toast ${kind === "ok" ? "is-ok" : kind === "err" ? "is-err" : ""}` }, text);
    toastStack.appendChild(node);
    setTimeout(() => {
      node.classList.add("is-leaving");
      setTimeout(() => node.remove(), 180);
    }, 3200);
  }

  // ── Custom confirm dialog ─────────────────────────────────────────────────

  function confirmAction({ title, desc, okLabel = "Confirm", danger = true }) {
    const dlg = $("[data-confirm-dialog]");
    if (!dlg || typeof dlg.showModal !== "function") {
      return Promise.resolve(window.confirm(`${title}\n\n${desc}`));
    }
    const titleEl = $("[data-confirm-title]", dlg);
    const descEl = $("[data-confirm-desc]", dlg);
    const okBtn = $("[data-confirm-ok]", dlg);
    const cancelBtn = $("[data-confirm-cancel]", dlg);
    titleEl.textContent = title;
    descEl.textContent = desc;
    okBtn.textContent = okLabel;
    okBtn.className = danger ? "btn btn-danger" : "btn btn-primary";

    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (dlg.open) dlg.close();
        resolve(val);
      };
      const onOk = () => done(true);
      const onCancel = () => done(false);
      const onBackdrop = (e) => { if (e.target === dlg) done(false); };
      const onClose = () => done(false);
      function cleanup() {
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        dlg.removeEventListener("click", onBackdrop);
        dlg.removeEventListener("close", onClose);
      }
      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      dlg.addEventListener("click", onBackdrop);
      dlg.addEventListener("close", onClose);
      dlg.showModal();
    });
  }

  // ── Theme toggle ──────────────────────────────────────────────────────────

  function initThemeToggle() {
    const btn = $("[data-theme-toggle]");
    if (!btn) return;
    const label = $("[data-theme-label]", btn);
    const syncLabel = () => {
      const dark = document.documentElement.getAttribute("data-theme") === "dark";
      if (label) label.textContent = dark ? "Light" : "Dark";
      btn.setAttribute("aria-pressed", dark ? "true" : "false");
    };
    syncLabel();
    btn.addEventListener("click", () => {
      const nextDark = document.documentElement.getAttribute("data-theme") !== "dark";
      if (nextDark) document.documentElement.setAttribute("data-theme", "dark");
      else document.documentElement.removeAttribute("data-theme");
      try { localStorage.setItem("toolpanel-theme", nextDark ? "dark" : "light"); } catch {}
      syncLabel();
    });
  }
  initThemeToggle();

  // ── Mobile navigation drawer ──────────────────────────────────────────────

  function initNavToggle() {
    const toggle = $("#nav-toggle");
    const sidebar = $("#sidebar");
    const nav = $("#primary-nav");
    if (!toggle || !sidebar || !nav) return;

    const setOpen = (open) => {
      sidebar.classList.toggle("is-nav-open", open);
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    };

    toggle.addEventListener("click", () => setOpen(!sidebar.classList.contains("is-nav-open")));
    nav.addEventListener("click", (e) => { if (e.target.closest("a")) setOpen(false); });
    document.addEventListener("click", (e) => {
      if (!sidebar.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") setOpen(false);
    });
    if (window.matchMedia) {
      const mq = window.matchMedia("(max-width: 820px)");
      const onChange = (m) => { if (!m.matches) setOpen(false); };
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
    }
  }
  initNavToggle();

  // ── Live rail status refresh ──────────────────────────────────────────────

  function initStatusRefresh() {
    const btn = $("[data-status-refresh]");
    if (!btn) return;
    btn.addEventListener("click", async () => {
      btn.classList.add("is-spinning");
      btn.disabled = true;
      const { status, data } = await jget("/api/status");
      btn.classList.remove("is-spinning");
      btn.disabled = false;
      if (status !== 200 || !data) {
        toast("Could not refresh Toolpanel status.", "err");
        return;
      }
      const seEl = $("[data-rail-se]");
      const tcEl = $("[data-rail-tc]");
      if (seEl && data.searchEngine) {
        const ok = !!data.searchEngine.reachable;
        const count = typeof data.searchEngine.documentCount === "number" ? ` · ${data.searchEngine.documentCount}` : "";
        seEl.innerHTML = "";
        seEl.append(
          el("span", { class: `dot ${ok ? "dot-ok" : "dot-bad"}`, "aria-hidden": "true" }),
          el("span", {}, ok ? `Online${count}` : "Offline"),
        );
      }
      if (tcEl && data.toolconnector) {
        const st = data.toolconnector.state;
        const map = {
          fresh: { dot: "dot-ok", text: "Connected" },
          recent: { dot: "dot-warn", text: "Idle" },
          failed: { dot: "dot-bad", text: "Auth error" },
          never: { dot: "dot-muted", text: "Waiting" },
        };
        const m = map[st] || map.never;
        tcEl.innerHTML = "";
        tcEl.append(
          el("span", { class: `dot ${m.dot}`, "aria-hidden": "true" }),
          el("span", {}, m.text),
        );
      }
      toast("System status refreshed.", "ok");
    });
  }
  initStatusRefresh();

  // ── Copy-to-clipboard & Overview snippet tabs ─────────────────────────────

  function bindCopyButton(btn, getText) {
    let resetTimer = null;
    btn.addEventListener("click", async () => {
      const value = getText();
      const ok = await copyText(value);
      const label = $("[data-copy-label]", btn);
      if (ok) {
        const prev = label ? label.textContent : "";
        btn.classList.add("is-copied");
        if (label) label.textContent = "Copied";
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          btn.classList.remove("is-copied");
          if (label && prev) label.textContent = prev;
        }, 1500);
      } else {
        toast("Clipboard unavailable — select and copy manually.", "err");
      }
    });
  }

  function initCopyButtons() {
    $$("[data-copy-btn]").forEach((btn) => {
      bindCopyButton(btn, () => btn.getAttribute("data-copy-btn") || "");
    });
    $$("[data-copy-target]").forEach((btn) => {
      bindCopyButton(btn, () => {
        const target = $(btn.getAttribute("data-copy-target"));
        return target ? target.textContent || "" : "";
      });
    });

    const tabWrap = $("[data-snippet-tabs]");
    const codeEl = $("#mcp-client-snippet");
    if (tabWrap && codeEl) {
      $$("[data-snippet-mode]", tabWrap).forEach((tab) => {
        tab.addEventListener("click", () => {
          const mode = tab.getAttribute("data-snippet-mode");
          $$("[data-snippet-mode]", tabWrap).forEach((b) => {
            const active = b === tab;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-selected", active ? "true" : "false");
          });
          codeEl.textContent =
            mode === "auto"
              ? codeEl.getAttribute("data-snippet-auto") || ""
              : codeEl.getAttribute("data-snippet-strict") || "";
        });
      });
    }
  }
  initCopyButtons();

  // ── Shared Slide-Over Server Inspector Drawer ─────────────────────────────

  const inspector = (() => {
    const backdrop = $("[data-drawer-backdrop]");
    const drawer = $("[data-inspector-drawer]");
    const titleEl = $("[data-inspector-title]");
    const mcpEl = $("[data-inspector-mcp]");
    const bodyEl = $("[data-inspector-body]");
    const closeBtn = $("[data-inspector-close]");

    if (!drawer || !backdrop) {
      return { open: () => {}, close: () => {} };
    }

    function close() {
      drawer.classList.remove("is-open");
      backdrop.classList.remove("is-open");
      drawer.setAttribute("aria-hidden", "true");
      setTimeout(() => {
        if (!drawer.classList.contains("is-open")) backdrop.hidden = true;
      }, 260);
    }

    closeBtn?.addEventListener("click", close);
    backdrop.addEventListener("click", close);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && drawer.classList.contains("is-open")) close();
    });

    function makeCopyFieldDark(label, value) {
      const btn = el("button", { type: "button", class: "copy-btn", "aria-label": `Copy ${label}` },
        el("span", { dataset: { copyLabel: "" } }, "Copy"),
      );
      bindCopyButton(btn, () => value);
      return el("div", { class: "copy-field" },
        el("div", { class: "copy-field-head" },
          el("span", { class: "copy-field-label" }, label),
          btn,
        ),
        el("div", { class: "copy-field-box" },
          el("span", { class: "copy-field-accent", "aria-hidden": "true" }),
          el("code", { class: "copy-field-value" }, value),
        ),
      );
    }

    async function open(mcpName, fallbackDoc = null) {
      titleEl.textContent = fallbackDoc?.display_name || mcpName;
      mcpEl.textContent = mcpName;
      bodyEl.innerHTML = "";
      bodyEl.appendChild(el("div", { class: "spinner-wrap" },
        el("span", { class: "spinner", "aria-hidden": "true" }),
        el("span", {}, "Loading server details & explain findings…"),
      ));

      backdrop.hidden = false;
      requestAnimationFrame(() => {
        backdrop.classList.add("is-open");
        drawer.classList.add("is-open");
        drawer.setAttribute("aria-hidden", "false");
      });

      const encoded = encodeURIComponent(mcpName);
      const [mcpRes, explainRes] = await Promise.all([
        jget(`/api/mcp/${encoded}`),
        jget(`/api/explain/${encoded}`),
      ]);

      const doc = (mcpRes.status === 200 && mcpRes.data?.mcp_server) || fallbackDoc;
      const explanation = explainRes.status === 200 ? explainRes.data?.explanation : null;

      bodyEl.innerHTML = "";
      if (!doc) {
        bodyEl.appendChild(el("p", { class: "muted" }, "Could not load server document from Toolhub."));
        return;
      }

      titleEl.textContent = doc.display_name || doc.mcp_name;
      mcpEl.textContent = doc.mcp_name;

      if (doc.base_url) {
        bodyEl.appendChild(el("div", { class: "inspector-section" }, makeCopyFieldDark("Direct MCP endpoint (base_url)", doc.base_url)));
      }

      if (doc.description) {
        bodyEl.appendChild(el("div", { class: "inspector-section" },
          el("span", { class: "inspector-section-title" }, "Description"),
          el("p", { style: { fontSize: "13px", lineHeight: "1.55", color: "var(--inspector-text)" } }, doc.description),
        ));
      }

      const kvItems = [
        ["Protocol", doc.protocol_version || "—"],
        ["Auth status", doc.auth_status || "unknown"],
        ["Health", doc.health_status || "unknown"],
        ["Provider", doc.provider || "—"],
        ["Auth methods", doc.auth_methods || "—"],
        ["Verified", doc.verified ? "Yes" : "No"],
      ];
      bodyEl.appendChild(el("div", { class: "inspector-section" },
        el("span", { class: "inspector-section-title" }, "Metadata"),
        el("dl", { class: "inspector-kv" },
          ...kvItems.map(([k, v]) => el("div", { class: "inspector-kv-item" }, el("dt", {}, k), el("dd", {}, v))),
        ),
      ));

      // Toolhub /explain findings
      const findings = Array.isArray(explanation?.findings)
        ? explanation.findings
        : Array.isArray(explanation)
          ? explanation
          : [];
      if (findings.length) {
        bodyEl.appendChild(el("div", { class: "inspector-section" },
          el("span", { class: "inspector-section-title" }, `Toolhub explain (${findings.length})`),
          ...findings.map((f) =>
            el("div", { class: "inspector-finding" },
              el("div", { class: "inspector-finding-fact" }, f.fact || f.summary || f.field || JSON.stringify(f)),
              f.effect ? el("div", { class: "inspector-finding-meta" }, `Agent effect: ${f.effect}`) : null,
              f.fix ? el("div", { class: "inspector-finding-meta", style: { color: "var(--signal)" } }, `How to improve: ${f.fix}`) : null,
              f.source ? el("div", { class: "inspector-finding-meta" }, `Source: ${f.source}${f.date ? ` · ${new Date(f.date).toLocaleDateString()}` : ""}`) : null,
            ),
          ),
        ));
      }

      // Tools list
      const tools = Array.isArray(doc.capabilities?.tools) ? doc.capabilities.tools : [];
      bodyEl.appendChild(el("div", { class: "inspector-section" },
        el("span", { class: "inspector-section-title" }, `Tools (${tools.length})`),
        ...(tools.length
          ? tools.slice(0, 60).map((t) =>
              el("div", { class: "inspector-tool" },
                el("div", { class: "inspector-tool-name" }, t.name || "(unnamed)"),
                t.description ? el("div", { class: "inspector-tool-desc" }, t.description) : null,
                (t.compact_schema || t.compactSchema)
                  ? el("div", { class: "inspector-tool-schema" }, t.compact_schema || t.compactSchema)
                  : null,
              ),
            )
          : [el("p", { style: { fontSize: "12.5px", color: "var(--inspector-muted)" } }, "No tools listed in capabilities.tools.")]),
      ));
    }

    return { open, close };
  })();

  // ── Shared UI helper builders ─────────────────────────────────────────────

  function spinnerEl(label) {
    return el("div", { class: "spinner-wrap" },
      el("span", { class: "spinner", "aria-hidden": "true" }),
      el("span", {}, label || "Loading…"),
    );
  }

  function envelopeToErrorState(status, data) {
    if (!data || typeof data !== "object") {
      return { kind: "unknown", status, message: "Unexpected response from Toolpanel." };
    }
    const err = String(data.error || "");
    if (err === "upstream_unreachable" || err === "network_error") {
      return {
        kind: "unreachable",
        status,
        message: data.message || "Toolhub is not reachable.",
        upstreamMessage: data.upstreamMessage,
        upstreamUrl: data.upstreamUrl,
      };
    }
    if (err === "upstream_error") {
      return {
        kind: "upstream",
        status,
        upstreamStatus: data.upstreamStatus,
        message: data.message || "Toolhub returned an error.",
        upstreamMessage: data.upstreamMessage,
        upstreamUrl: data.upstreamUrl,
      };
    }
    if (err === "invalid_input") {
      return { kind: "input", status, message: data.message || "Invalid input." };
    }
    return { kind: "unknown", status, message: data.message || `HTTP ${status}`, upstreamMessage: data.upstreamMessage };
  }

  function renderErrorBox(e) {
    const box = el("div", { class: `result-error result-error--${e.kind}` });
    const pill = e.kind === "unreachable" ? "UNREACHABLE"
      : e.kind === "upstream" ? `UPSTREAM HTTP ${e.upstreamStatus ?? e.status ?? "?"}`
      : e.kind === "input" ? "INVALID INPUT"
      : `HTTP ${e.status ?? "?"}`;
    box.appendChild(el("span", { class: "result-error-pill" }, pill));
    box.appendChild(el("p", { class: "result-error-msg" }, e.message || "Request failed."));
    if (e.upstreamMessage) box.appendChild(el("p", { class: "result-error-upstream" }, `Toolhub said: ${e.upstreamMessage}`));
    if (e.upstreamUrl) box.appendChild(el("p", { class: "result-error-url" }, `Upstream: ${e.upstreamUrl}`));
    if (e.kind === "unreachable") {
      box.appendChild(el("p", { class: "result-error-hint" },
        "Start Toolhub (",
        el("code", {}, "cd packages/toolhub && SEARCH_BACKEND=memory npm run dev"),
        ") and verify ",
        el("code", {}, "SEARCH_ENGINE_BASE_URL"),
        ".",
      ));
    }
    return box;
  }

  function statusBadge(value, kindMap) {
    if (!value) return el("span", { class: "muted" }, "—");
    const cls = kindMap[String(value).toLowerCase()] || "";
    return el("span", { class: `badge ${cls}` }, String(value));
  }

  const HEALTH_BADGES = {
    healthy: "badge-ok",
    ok: "badge-ok",
    degraded: "badge-warn",
    needs_address: "badge-warn",
    unhealthy: "badge-bad",
    unreachable: "badge-bad",
  };

  const AUTH_BADGES = {
    open: "badge-ok",
    none: "badge-ok",
    partial: "badge-info",
    required: "badge-warn",
    oauth: "badge-warn",
    api_key: "badge-warn",
  };

  const COST_BADGES = {
    free: "badge-ok",
    partly_paid: "badge-warn",
    paid: "badge-bad",
  };

  // ── Toolconnector Search-Engines Editor ───────────────────────────────────

  function initToolconnector() {
    const list = $("#engines-list");
    if (!list) return;

    const addBtn = $("[data-engine-add]");
    const presetBtns = $$("[data-engine-preset]");
    const adoptDefaultBtn = $("[data-engine-adopt-default]");
    const resetBtn = $("[data-engine-reset]");
    const saveBtns = [
      $("[data-engine-save]"),
      $("[data-engine-save-top]"),
    ].filter(Boolean);
    const msgEl = $("[data-engine-msg]");
    const defaultBanner = $("[data-default-banner]");
    const customBanner = $("[data-custom-banner]");

    const publicUrl = list.dataset.publicUrl || window.location.origin;
    const toolhubUrl = list.dataset.toolhubUrl || "http://127.0.0.1:7600";
    const TRANSPORTS = ["http", "mcp-http", "mcp-sse", "mcp-stdio"];
    const AUTH_TYPES = ["bearer", "basic", "header"];
    const dragState = { row: null };

    let dirty = false;
    function setDirty(v) {
      dirty = v;
      saveBtns.forEach((b) => b.classList.toggle("is-dirty", v));
    }

    function setUsingDefaultUI(usingDefault) {
      defaultBanner?.classList.toggle("is-hidden", !usingDefault);
      customBanner?.classList.toggle("is-hidden", usingDefault);
    }

    function clearErrors() {
      $$(".engine .is-invalid", list).forEach((n) => n.classList.remove("is-invalid"));
      $$(".engine .field-error", list).forEach((n) => n.remove());
    }

    function showFieldError(row, fieldName, message) {
      if (!row) return;
      row.classList.remove("is-collapsed");
      const input =
        row.querySelector(`[data-field="${CSS.escape(fieldName)}"]`) ||
        row.querySelector(`[data-field^="${CSS.escape(fieldName)}."]`);
      if (!input) return;
      input.classList.add("is-invalid");
      const label = input.closest("label.field");
      if (!label) return;
      let err = label.querySelector(".field-error");
      if (!err) {
        err = el("span", { class: "field-error" });
        label.appendChild(err);
      }
      err.textContent = message;
    }

    function endpointMeta(transport) {
      if (transport === "mcp-stdio") {
        return { label: "endpoint (executable command)", placeholder: "npx" };
      }
      if (transport === "mcp-http" || transport === "mcp-sse") {
        return { label: "endpoint (MCP server URL)", placeholder: "https://search.example.com/mcp" };
      }
      return { label: "endpoint (HTTP search URL)", placeholder: `${toolhubUrl}/search` };
    }

    function readRowEngine(row) {
      const get = (n) => row.querySelector(`[data-field="${n}"]`);
      const val = (n) => (get(n) ? String(get(n).value || "").trim() : "");
      const transport = val("transport") || "http";
      const engine = {
        id: val("id"),
        label: val("label"),
        transport,
        endpoint: val("endpoint"),
        timeoutMs: Number.parseInt(val("timeoutMs") || "10000", 10) || 10000,
        enabled: get("enabled")?.checked ?? true,
      };
      if (transport === "mcp-stdio") {
        const argsVal = val("args");
        if (argsVal) engine.args = argsVal.split(",").map((s) => s.trim()).filter(Boolean);
      } else {
        const schemaUrl = val("schemaUrl");
        if (schemaUrl) engine.schemaUrl = schemaUrl;
      }
      if (val("notes")) engine.notes = val("notes");
      const authType = val("auth.type");
      if (authType) {
        const auth = { type: authType };
        if (val("auth.tokenEnv")) auth.tokenEnv = val("auth.tokenEnv");
        if (authType === "header" && val("auth.headerName")) auth.headerName = val("auth.headerName");
        engine.auth = auth;
      }
      return engine;
    }

    function syncTransportFields(transport, row) {
      // Snapshot current values before rebuilding transport-specific input
      const curArgs = row.querySelector('[data-field="args"]');
      const curSchema = row.querySelector('[data-field="schemaUrl"]');
      if (curArgs) row._args = curArgs.value;
      if (curSchema) row._schemaUrl = curSchema.value;

      const epInput = row.querySelector('[data-field="endpoint"]');
      const epLabel = epInput?.closest("label.field")?.querySelector("span");
      const meta = endpointMeta(transport);
      if (epLabel) epLabel.textContent = meta.label;
      if (epInput) epInput.placeholder = meta.placeholder;

      const transTag = row.querySelector("[data-row-transport-tag]");
      if (transTag) transTag.textContent = transport;

      const optSlot = row.querySelector("[data-transport-options]");
      if (!optSlot) return;
      optSlot.innerHTML = "";

      if (transport === "mcp-stdio") {
        optSlot.appendChild(
          el("label", { class: "field" },
            el("span", {}, "args (comma-separated, required for mcp-stdio)"),
            el("input", {
              type: "text",
              dataset: { field: "args" },
              value: row._args ?? "",
              placeholder: "-y, @acme/search-mcp",
              oninput: () => setDirty(true),
            }),
          ),
        );
      } else {
        optSlot.appendChild(
          el("label", { class: "field" },
            el("span", {}, "schemaUrl (optional full http(s) URL)"),
            el("input", {
              type: "url",
              dataset: { field: "schemaUrl" },
              value: row._schemaUrl ?? "",
              placeholder: `${publicUrl}/api/search/schema`,
              oninput: () => setDirty(true),
            }),
          ),
        );
      }
    }

    function syncAuthFields(authType, row) {
      const tokenField = row.querySelector('[data-field="auth.tokenEnv"]')?.closest("label.field");
      const headerField = row.querySelector('[data-field="auth.headerName"]')?.closest("label.field");
      if (tokenField) tokenField.style.display = authType ? "" : "none";
      if (headerField) headerField.style.display = authType === "header" ? "" : "none";
    }

    function renderEngineRow(engine, opts = {}) {
      const startExpanded = opts.expanded === true;
      const row = el("div", {
        class: `engine${startExpanded ? "" : " is-collapsed"}${engine.enabled === false ? " is-disabled-engine" : ""}`,
        draggable: "true",
      });
      row._args = Array.isArray(engine.args) ? engine.args.join(", ") : "";
      row._schemaUrl = engine.schemaUrl || "";

      // Drag-and-drop reordering
      row.addEventListener("dragstart", (e) => {
        row.classList.add("is-dragging");
        try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", engine.id || ""); } catch {}
        dragState.row = row;
      });
      row.addEventListener("dragend", () => {
        row.classList.remove("is-dragging");
        $$(".engine.is-drag-target", list).forEach((n) => n.classList.remove("is-drag-target"));
        dragState.row = null;
      });
      row.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (!dragState.row || dragState.row === row) return;
        const rect = row.getBoundingClientRect();
        row.classList.add("is-drag-target");
        row.dataset.dropSide = e.clientY < rect.top + rect.height / 2 ? "above" : "below";
      });
      row.addEventListener("dragleave", () => row.classList.remove("is-drag-target"));
      row.addEventListener("drop", (e) => {
        e.preventDefault();
        if (!dragState.row || dragState.row === row) return;
        row.classList.remove("is-drag-target");
        if (row.dataset.dropSide === "above") list.insertBefore(dragState.row, row);
        else list.insertBefore(dragState.row, row.nextSibling);
        setDirty(true);
      });

      const titleText = el("span", { class: "engine-title-text" }, engine.label || engine.id || "New search engine");
      const idChip = el("span", { class: "engine-id-chip" }, engine.id ? `(${engine.id})` : "");
      const transportTag = el("span", { class: "transport-tag", dataset: { rowTransportTag: "" } }, engine.transport || "http");
      const testBadge = el("span", { class: "engine-test-badge is-hidden" });
      const testDetail = el("div", { class: "engine-test-detail is-hidden" });

      const testBtn = el("button", {
        type: "button",
        class: "btn btn-ghost btn-sm",
        onclick: async (e) => {
          e.stopPropagation();
          const current = readRowEngine(row);
          testBtn.disabled = true;
          testBtn.textContent = "Testing…";
          const { status, data } = await jsend("/api/connector/test-engine", current, "POST");
          testBtn.disabled = false;
          testBtn.textContent = "Test";
          if (status === 200 && data) {
            testBadge.classList.remove("is-hidden", "is-ok", "is-bad");
            testBadge.classList.add(data.ok ? "is-ok" : "is-bad");
            testBadge.textContent = data.summary || (data.ok ? "Reachable" : "Failed");
            testDetail.classList.remove("is-hidden", "is-ok", "is-bad");
            testDetail.classList.add(data.ok ? "is-ok" : "is-bad");
            testDetail.textContent = data.detail || data.summary || "";
          } else {
            toast(data?.message || "Test failed.", "err");
          }
        },
      }, "Test");

      const moveUpBtn = el("button", {
        type: "button",
        class: "engine-move-btn",
        title: "Move up",
        "aria-label": "Move engine up",
        onclick: (e) => {
          e.stopPropagation();
          if (row.previousElementSibling) {
            list.insertBefore(row, row.previousElementSibling);
            setDirty(true);
          }
        },
      }, "↑");

      const moveDownBtn = el("button", {
        type: "button",
        class: "engine-move-btn",
        title: "Move down",
        "aria-label": "Move engine down",
        onclick: (e) => {
          e.stopPropagation();
          if (row.nextElementSibling) {
            list.insertBefore(row.nextElementSibling, row);
            setDirty(true);
          }
        },
      }, "↓");

      const removeBtn = el("button", {
        type: "button",
        class: "btn btn-ghost btn-sm",
        onclick: (e) => {
          e.stopPropagation();
          row.remove();
          setDirty(true);
          renderEmptyStateIfNeeded();
        },
      }, "Remove");

      const head = el("div", { class: "engine-head" },
        el("span", { class: "engine-drag-handle", title: "Drag to reorder", "aria-hidden": "true" }, "⋮⋮"),
        el("div", { class: "engine-title-wrap" },
          el("span", { class: "engine-chevron", "aria-hidden": "true" }, "▾"),
          titleText,
          idChip,
          transportTag,
          testBadge,
        ),
        el("div", { class: "engine-head-actions" },
          el("div", { class: "engine-reorder" }, moveUpBtn, moveDownBtn),
          testBtn,
          removeBtn,
        ),
      );

      head.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        row.classList.toggle("is-collapsed");
      });

      const makeInput = (field, label, type, value, extra = {}) =>
        el("label", { class: "field" },
          el("span", {}, label),
          el("input", {
            type,
            dataset: { field },
            value: value ?? "",
            oninput: (ev) => {
              setDirty(true);
              if (extra.onInput) extra.onInput(ev.target.value);
            },
            ...(extra.attrs || {}),
          }),
        );

      const syncHeader = () => {
        const curLabel = row.querySelector('[data-field="label"]')?.value.trim() || "";
        const curId = row.querySelector('[data-field="id"]')?.value.trim() || "";
        titleText.textContent = curLabel || curId || "New search engine";
        idChip.textContent = curId ? `(${curId})` : "";
      };

      const idField = makeInput("id", "id (lowercase, dashes)", "text", engine.id || "", {
        attrs: { placeholder: "my-toolhub" },
        onInput: syncHeader,
      });
      const labelField = makeInput("label", "label (display name)", "text", engine.label || "", {
        attrs: { placeholder: "My Local Toolhub" },
        onInput: syncHeader,
      });

      const transportSelect = el("select", {
        dataset: { field: "transport" },
        onchange: (e) => {
          syncTransportFields(e.target.value, row);
          setDirty(true);
        },
      }, ...TRANSPORTS.map((t) => el("option", { value: t, selected: t === (engine.transport || "http") }, t)));

      const epMeta = endpointMeta(engine.transport || "http");
      const endpointField = makeInput("endpoint", epMeta.label, "text", engine.endpoint || "", {
        attrs: { placeholder: epMeta.placeholder },
      });

      const transportOptSlot = el("div", { dataset: { transportOptions: "" } });

      const authSelect = el("select", {
        dataset: { field: "auth.type" },
        onchange: (e) => {
          syncAuthFields(e.target.value, row);
          setDirty(true);
        },
      },
        el("option", { value: "" }, "none"),
        ...AUTH_TYPES.map((t) => el("option", { value: t, selected: engine.auth?.type === t }, t)),
      );
      const tokenField = makeInput("auth.tokenEnv", "tokenEnv (env var name)", "text", engine.auth?.tokenEnv || "", {
        attrs: { placeholder: "MY_SEARCH_TOKEN" },
      });
      const headerField = makeInput("auth.headerName", "headerName", "text", engine.auth?.headerName || "", {
        attrs: { placeholder: "X-API-Key" },
      });

      const notesArea = el("label", { class: "field" },
        el("span", {}, "notes (shown to AI agent in search tool description)"),
        el("textarea", {
          dataset: { field: "notes" },
          rows: "2",
          placeholder: "Optional hint about what tools live in this index…",
          oninput: () => setDirty(true),
        }, engine.notes || ""),
      );
      const timeoutField = makeInput("timeoutMs", "timeoutMs", "number", engine.timeoutMs ?? 10000, {
        attrs: { min: "500", max: "60000" },
      });
      const enabledCheckbox = el("input", {
        type: "checkbox",
        dataset: { field: "enabled" },
        checked: engine.enabled !== false,
        onchange: (e) => {
          row.classList.toggle("is-disabled-engine", !e.target.checked);
          setDirty(true);
        },
      });

      const sectionBlock = (title, wide, ...kids) =>
        el("div", { class: `engine-section${wide ? " engine-section-wide" : ""}` },
          el("div", { class: "engine-section-title" }, title),
          el("div", { class: "engine-section-body" }, ...kids),
        );

      const grid = el("div", { class: "engine-grid" },
        testDetail,
        sectionBlock("Identity", false, idField, labelField),
        sectionBlock("Connection", false,
          el("label", { class: "field" }, el("span", {}, "transport"), transportSelect),
          endpointField,
          transportOptSlot,
        ),
        sectionBlock("Authentication", false,
          el("label", { class: "field" }, el("span", {}, "auth.type"), authSelect),
          tokenField,
          headerField,
        ),
        sectionBlock("Behaviour", false,
          timeoutField,
          el("label", { class: "field checkbox-row" }, enabledCheckbox, el("span", {}, "Engine enabled")),
        ),
        sectionBlock("Agent notes", true, notesArea),
      );

      const bodyWrap = el("div", { class: "engine-body-wrap" }, el("div", { class: "engine-body-inner" }, grid));
      row.append(head, bodyWrap);

      // Remove empty placeholder if present
      $(".engines-empty-state", list)?.remove();
      list.appendChild(row);

      syncTransportFields(engine.transport || "http", row);
      syncAuthFields(engine.auth?.type || "", row);
      return row;
    }

    function renderEmptyStateIfNeeded() {
      if ($$(".engine", list).length > 0) return;
      if ($(".engines-empty-state", list)) return;
      list.appendChild(
        el("div", { class: "empty-prompt engines-empty-state" },
          el("p", {}, "No custom engines in this list."),
          el("p", { class: "muted" }, "Use a preset above to add Toolhub or an MCP search endpoint, or keep the built-in default."),
        ),
      );
    }

    function addNewEngine(template) {
      const row = renderEngineRow(template, { expanded: true });
      setDirty(true);
      row.scrollIntoView({ behavior: "smooth", block: "nearest" });
      const target = row.querySelector(template.id ? '[data-field="endpoint"]' : '[data-field="id"]');
      if (target) setTimeout(() => target.focus(), 180);
    }

    // Initial render
    let initial = [];
    try { initial = JSON.parse(list.dataset.engines || "[]"); } catch {}
    if (initial.length) {
      initial.forEach((e, i) => renderEngineRow(e, { expanded: i === 0 && initial.length === 1 }));
    } else {
      renderEmptyStateIfNeeded();
    }

    addBtn?.addEventListener("click", () => {
      addNewEngine({ id: "", label: "", transport: "http", endpoint: "", timeoutMs: 10000, enabled: true });
    });

    presetBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.getAttribute("data-engine-preset");
        if (kind === "local-toolhub") {
          addNewEngine({
            id: "local-toolhub",
            label: "Local Toolhub",
            transport: "http",
            endpoint: `${toolhubUrl}/search`,
            schemaUrl: `${publicUrl}/api/search/schema`,
            timeoutMs: 10000,
            enabled: true,
          });
        } else if (kind === "mcp-http") {
          addNewEngine({
            id: "mcp-search",
            label: "MCP Search Server",
            transport: "mcp-http",
            endpoint: "http://127.0.0.1:3003/mcp",
            timeoutMs: 10000,
            enabled: true,
          });
        }
      });
    });

    adoptDefaultBtn?.addEventListener("click", () => {
      try {
        const def = JSON.parse(list.dataset.defaultEngine || "null");
        if (def) addNewEngine(def);
      } catch {}
    });

    resetBtn?.addEventListener("click", async () => {
      const ok = await confirmAction({
        title: "Revert to built-in default?",
        desc: "This removes toolpanel-config/search-engines.json so Toolconnector automatically receives this Toolpanel's built-in search engine.",
        okLabel: "Revert to default",
        danger: true,
      });
      if (!ok) return;
      const { status } = await jdel("/api/connector/config");
      if (status === 200) {
        $$(".engine", list).forEach((n) => n.remove());
        renderEmptyStateIfNeeded();
        setUsingDefaultUI(true);
        setDirty(false);
        setMsg(msgEl, "Reverted to built-in default engine.", "ok");
        toast("Reverted to built-in default engine.", "ok");
      } else {
        toast("Could not reset configuration.", "err");
      }
    });

    async function saveConfig() {
      clearErrors();
      const rows = $$(".engine", list);
      const engines = rows.map(readRowEngine);

      setMsg(msgEl, "Saving configuration…");
      saveBtns.forEach((b) => { b.disabled = true; });
      const { status, data } = await jsend("/api/connector/config", { searchEngines: engines }, "PUT");
      saveBtns.forEach((b) => { b.disabled = false; });

      if (status === 200 && data?.success) {
        const text = `Saved ${engines.length} engine${engines.length === 1 ? "" : "s"} to search-engines.json.`;
        setMsg(msgEl, text, "ok");
        toast(text, "ok");
        setDirty(false);
        setUsingDefaultUI(false);
      } else if (data && Array.isArray(data.invalid) && data.invalid.length) {
        let firstBadRow = null;
        for (const err of data.invalid) {
          const row = rows[err.index] ?? null;
          if (!row) continue;
          if (!firstBadRow) firstBadRow = row;
          showFieldError(row, err.field || "id", err.message);
        }
        const n = data.invalid.length;
        const msg = `Fix ${n} validation issue${n === 1 ? "" : "s"} highlighted below.`;
        setMsg(msgEl, msg, "err");
        toast(msg, "err");
        firstBadRow?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } else {
        const msg = data?.message || "Save failed.";
        setMsg(msgEl, msg, "err");
        toast(msg, "err");
      }
    }

    saveBtns.forEach((b) => b.addEventListener("click", saveConfig));
  }
  initToolconnector();

  // ── Toolhub Search Panel ──────────────────────────────────────────────────

  function initSearch() {
    const form = $("[data-search-form]");
    const results = $("[data-results]");
    const facetsEl = $("[data-facets]");
    const pagination = $("[data-pagination]");
    const resultsMeta = $("[data-results-meta]");
    if (!form || !results) return;

    const qInput = form.elements["q"];
    const tagsInput = form.elements["tags"];
    const providerInput = form.elements["provider"];
    const limitInput = form.elements["limit"];
    const noLoginInput = form.elements["no_login"];
    const excludePaidInput = form.elements["exclude_paid"];
    const excludeUnhealthyInput = form.elements["exclude_unhealthy"];

    let activeOffset = 0;

    function readLimit() {
      const n = Number.parseInt(limitInput?.value || "20", 10);
      return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 20;
    }

    function readSelectedTags() {
      return String(tagsInput?.value || "").split(",").map((s) => s.trim()).filter(Boolean);
    }

    async function runSearch(offset = 0) {
      activeOffset = Math.max(0, offset);
      const q = String(qInput.value || "").trim();
      if (!q) {
        results.innerHTML = "";
        results.appendChild(renderErrorBox({ kind: "input", message: "Enter a search query." }));
        if (pagination) pagination.hidden = true;
        if (resultsMeta) resultsMeta.textContent = "";
        return;
      }

      const tags = readSelectedTags();
      const provider = String(providerInput?.value || "").trim();
      const limit = readLimit();
      const body = {
        query: q,
        limit,
        offset: activeOffset,
        ...(tags.length ? { tags } : {}),
        ...(provider ? { provider } : {}),
        ...(noLoginInput?.checked ? { no_login: true } : {}),
        ...(excludePaidInput?.checked ? { exclude_paid: true } : {}),
        ...(excludeUnhealthyInput?.checked ? { exclude_unhealthy: true } : {}),
      };

      results.setAttribute("aria-busy", "true");
      results.innerHTML = "";
      results.appendChild(spinnerEl("Searching Toolhub…"));
      if (pagination) pagination.hidden = true;

      const { status, data } = await jsend("/api/search", body, "POST");
      results.setAttribute("aria-busy", "false");

      if (!data || status !== 200) {
        results.innerHTML = "";
        results.appendChild(renderErrorBox(envelopeToErrorState(status, data)));
        if (resultsMeta) resultsMeta.textContent = "";
        return;
      }

      if (data.facets) renderFacets(data.facets);

      const hits = Array.isArray(data.hits) ? data.hits : [];
      const toolHits = Array.isArray(data.toolHits) ? data.toolHits : [];
      const total = typeof data.total === "number" ? data.total : hits.length;
      const effectiveLimit = typeof data.limit === "number" ? data.limit : limit;
      const effectiveOffset = typeof data.offset === "number" ? data.offset : activeOffset;

      if (resultsMeta) {
        const parts = [`${total} server${total === 1 ? "" : "s"}`];
        if (toolHits.length) parts.push(`${toolHits.length} matched tool${toolHits.length === 1 ? "" : "s"}`);
        if (typeof data.processingTimeMs === "number") parts.push(`${Math.round(data.processingTimeMs)}ms`);
        if (data.intent) parts.push(`intent: ${data.intent}`);
        resultsMeta.textContent = parts.join(" · ");
      }

      if (!hits.length) {
        renderEmpty(q, { tags, provider });
      } else {
        renderHits(hits, toolHits);
      }

      renderPagination(total, effectiveLimit, effectiveOffset, hits.length);
    }

    function renderEmpty(q, filters) {
      results.innerHTML = "";
      const active = [];
      if (filters.provider) active.push(`provider=${filters.provider}`);
      if (filters.tags.length) active.push(`tags=${filters.tags.join(",")}`);
      if (noLoginInput?.checked) active.push("no_login");
      if (excludePaidInput?.checked) active.push("exclude_paid");
      if (excludeUnhealthyInput?.checked) active.push("exclude_unhealthy");

      results.appendChild(
        el("div", { class: "empty-prompt" },
          el("p", {}, "No matching MCP servers for ", el("code", {}, q), "."),
          active.length
            ? el("p", { class: "muted" }, `Active filters: ${active.join(" · ")}. Try loosening them.`)
            : el("p", { class: "muted" }, "Try a broader query or add servers in Index Admin."),
        ),
      );
    }

    function renderHits(hits, toolHits) {
      results.innerHTML = "";
      const toolsByServer = {};
      for (const t of toolHits) (toolsByServer[t.server_mcp_name] ||= []).push(t);

      hits.forEach((h, idx) => {
        const badges = [];
        if (h.verified) badges.push(el("span", { class: "badge badge-info" }, "Verified"));
        if (h.health_status) badges.push(statusBadge(h.health_status, HEALTH_BADGES));
        if (h.auth_status) badges.push(statusBadge(`auth: ${h.auth_status}`, { "auth: open": "badge-ok", "auth: partial": "badge-info", "auth: required": "badge-warn" }));
        if (h.cost?.cost && h.cost.cost !== "unknown") badges.push(statusBadge(h.cost.cost, COST_BADGES));
        if (h.protocol_version) badges.push(el("span", { class: "badge" }, `MCP ${h.protocol_version}`));

        const inspectBtn = el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          onclick: () => inspector.open(h.mcp_name, h),
        }, "Inspect");

        const card = el("article", { class: "hit", style: { "--row-i": String(Math.min(idx, 8)) } },
          el("div", { class: "hit-top" },
            el("div", { class: "hit-head" },
              el("span", { class: "hit-name" }, h.display_name || h.mcp_name),
              el("span", { class: "hit-mcp" }, h.mcp_name),
            ),
            inspectBtn,
          ),
          badges.length ? el("div", { class: "hit-badges" }, ...badges) : null,
          h.description ? el("p", { class: "hit-desc" }, h.description) : null,
          h.base_url ? el("div", { class: "hit-url-row" }, el("span", {}, "Endpoint:"), el("code", {}, h.base_url)) : null,
          h.tags?.length ? el("div", { class: "hit-tags" }, ...h.tags.map((t) => el("span", { class: "badge" }, t))) : null,
        );

        const tools = toolsByServer[h.mcp_name] || [];
        if (tools.length) {
          const toolsEl = el("div", { class: "hit-tools" });
          for (const t of tools) {
            toolsEl.appendChild(
              el("div", { class: "tool-hit" },
                el("div", { class: "tool-hit-head" },
                  el("span", { class: "tool-hit-name" }, t.name),
                  t.cost && t.cost !== "unknown" ? statusBadge(t.cost, COST_BADGES) : null,
                  t.login && t.login !== "unknown" ? statusBadge(`login: ${t.login}`, { "login: none": "badge-ok", "login: oauth": "badge-warn", "login: api_key": "badge-warn", "login: required": "badge-warn" }) : null,
                ),
                t.compactSchema ? el("div", { class: "tool-hit-schema" }, t.compactSchema) : null,
                t.description ? el("div", { class: "muted", style: { fontSize: "12px" } }, t.description) : null,
              ),
            );
          }
          card.appendChild(toolsEl);
        }

        results.appendChild(card);
      });
    }

    function renderPagination(total, limit, offset, shown) {
      if (!pagination) return;
      pagination.innerHTML = "";
      if (total <= limit) {
        pagination.hidden = true;
        return;
      }
      pagination.hidden = false;
      const from = offset + 1;
      const to = Math.min(offset + shown, total);
      pagination.appendChild(
        el("div", { class: "pagination-bar" },
          el("span", { class: "pagination-info" }, `Showing ${from}–${to} of ${total}`),
          el("div", { class: "pagination-buttons" },
            el("button", {
              type: "button",
              class: "btn btn-secondary btn-sm",
              disabled: offset <= 0,
              onclick: () => runSearch(Math.max(0, offset - limit)),
            }, "Previous"),
            el("button", {
              type: "button",
              class: "btn btn-secondary btn-sm",
              disabled: offset + limit >= total,
              onclick: () => runSearch(offset + limit),
            }, "Next"),
          ),
        ),
      );
    }

    function renderFacets(f) {
      if (!facetsEl) return;
      facetsEl.innerHTML = "";
      const selectedTags = readSelectedTags();
      const selectedProvider = String(providerInput?.value || "").trim();

      const groups = [
        { key: "tags", label: "Tags" },
        { key: "provider", label: "Providers" },
      ];
      let any = false;
      for (const g of groups) {
        const map = f?.[g.key];
        if (!map || typeof map !== "object") continue;
        const entries = Object.entries(map).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 24);
        if (!entries.length) continue;
        any = true;
        const groupEl = el("div", { class: "facet-group" }, el("span", { class: "facet-group-title" }, g.label));
        for (const [k, v] of entries) {
          const isSelected = g.key === "provider" ? selectedProvider === k : selectedTags.includes(k);
          groupEl.appendChild(
            el("button", {
              type: "button",
              class: `facet${isSelected ? " is-selected" : ""}`,
              onclick: () => {
                if (g.key === "provider") {
                  providerInput.value = isSelected ? "" : k;
                } else {
                  const next = isSelected ? selectedTags.filter((x) => x !== k) : [...selectedTags, k];
                  tagsInput.value = next.join(", ");
                }
                if (qInput.value.trim()) runSearch(0);
                else renderFacets(f);
              },
            }, k, el("span", { class: "facet-count" }, String(v))),
          );
        }
        facetsEl.appendChild(groupEl);
      }

      const hasAnyFilter =
        selectedTags.length > 0 ||
        !!selectedProvider ||
        noLoginInput?.checked ||
        excludePaidInput?.checked ||
        excludeUnhealthyInput?.checked;

      if (any && hasAnyFilter) {
        facetsEl.appendChild(
          el("button", {
            type: "button",
            class: "facet facet-clear",
            onclick: () => {
              tagsInput.value = "";
              providerInput.value = "";
              if (noLoginInput) noLoginInput.checked = false;
              if (excludePaidInput) excludePaidInput.checked = false;
              if (excludeUnhealthyInput) excludeUnhealthyInput.checked = false;
              if (qInput.value.trim()) runSearch(0);
              else renderFacets(f);
            },
          }, "Clear filters ×"),
        );
      }
    }

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      runSearch(0);
    });

    for (const cb of [noLoginInput, excludePaidInput, excludeUnhealthyInput]) {
      cb?.addEventListener("change", () => {
        if (qInput.value.trim()) runSearch(0);
      });
    }

    // Load initial facets
    jget("/api/facets").then(({ status, data }) => {
      if (status === 200 && data?.facets) renderFacets(data.facets);
    });
  }
  initSearch();

  // ── Toolhub Index Admin ───────────────────────────────────────────────────

  function initSearchAdmin() {
    const rows = $("#admin-rows");
    const modal = $("[data-modal]");
    const modalForm = $("[data-admin-form]");
    if (!rows || !modal || !modalForm) return;

    const addBtns = [$("[data-admin-add]"), $("[data-admin-add-top]")].filter(Boolean);
    const reindexBtn = $("[data-admin-reindex]");
    const refreshBtn = $("[data-admin-refresh]");
    const filterInput = $("[data-admin-filter]");
    const msgEl = $("[data-admin-msg]");
    const modalTitle = $("[data-modal-title]");
    const modalMsg = $("[data-modal-msg]");
    const probeBtn = $("[data-admin-probe]");
    const probeMsg = $("[data-probe-msg]");
    const formatJsonBtn = $("[data-format-json]");
    const closeBtns = $$("[data-modal-close]");
    const countEl = $("[data-admin-count]");

    let docs = [];
    let filterQuery = "";
    let sortState = { key: "mcp_name", dir: "asc" };

    function toolCount(d) {
      return Array.isArray(d?.capabilities?.tools) ? d.capabilities.tools.length : 0;
    }

    function sortDocs(list) {
      const { key, dir } = sortState;
      const sign = dir === "asc" ? 1 : -1;
      const val = (d) => {
        if (key === "updated_at") return d.updated_at ? new Date(d.updated_at).getTime() || 0 : 0;
        if (key === "tools") return toolCount(d);
        const v = d[key];
        return typeof v === "string" ? v.toLowerCase() : (v ?? "");
      };
      return [...list].sort((a, b) => {
        const va = val(a), vb = val(b);
        if (va < vb) return -1 * sign;
        if (va > vb) return 1 * sign;
        return String(a.mcp_name || "").localeCompare(String(b.mcp_name || ""));
      });
    }

    function syncSortHeaders() {
      $$("th.sortable").forEach((th) => {
        const isActive = th.dataset.sort === sortState.key;
        th.setAttribute("aria-sort", isActive ? (sortState.dir === "asc" ? "ascending" : "descending") : "none");
        const arrow = th.querySelector(".sort-arrow");
        if (arrow) arrow.textContent = isActive ? (sortState.dir === "asc" ? "▲" : "▼") : "";
      });
    }

    function matchesFilter(d) {
      if (!filterQuery) return true;
      const q = filterQuery.toLowerCase();
      return [
        d.mcp_name || "",
        d.display_name || "",
        d.base_url || "",
        d.provider || "",
        d.health_status || "",
        d.auth_status || "",
        (d.tags || []).join(" "),
      ].join(" ").toLowerCase().includes(q);
    }

    function rerender() {
      rows.innerHTML = "";
      const filtered = docs.filter(matchesFilter);
      if (countEl) {
        countEl.textContent = filterQuery ? `${filtered.length}/${docs.length}` : String(docs.length);
      }

      if (!docs.length) {
        rows.appendChild(
          el("tr", {},
            el("td", { colspan: 7, class: "admin-empty" },
              el("div", { class: "admin-empty-inner" },
                el("p", {}, "No MCP servers indexed in Toolhub yet."),
                el("p", { class: "muted" }, "Click ", el("strong", {}, "Add MCP server"), " to index one (you can probe a live MCP 2026-07-28 URL to auto-fill its tools)."),
              ),
            ),
          ),
        );
        return;
      }

      if (!filtered.length) {
        rows.appendChild(
          el("tr", {},
            el("td", { colspan: 7, class: "admin-empty" },
              el("span", { class: "muted" }, `No servers match "${filterQuery}". `),
              el("button", {
                type: "button",
                class: "btn btn-secondary btn-sm",
                onclick: () => {
                  if (filterInput) filterInput.value = "";
                  filterQuery = "";
                  rerender();
                },
              }, "Clear filter"),
            ),
          ),
        );
        return;
      }

      for (const d of sortDocs(filtered)) {
        const count = toolCount(d);
        const tr = el("tr", {},
          el("td", {},
            el("div", { class: "server-cell" },
              el("span", { class: "server-cell-title" },
                d.display_name || d.mcp_name,
                d.verified ? el("span", { class: "badge badge-info" }, "Verified") : null,
              ),
              el("span", { class: "server-cell-sub" }, d.mcp_name || ""),
              d.base_url ? el("span", { class: "server-cell-url", title: d.base_url }, d.base_url) : null,
            ),
          ),
          el("td", {}, d.provider || el("span", { class: "muted" }, "—")),
          el("td", {}, statusBadge(d.auth_status, AUTH_BADGES)),
          el("td", {}, statusBadge(d.health_status, HEALTH_BADGES)),
          el("td", { style: { fontVariantNumeric: "tabular-nums" } }, String(count)),
          el("td", { style: { whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" } },
            d.updated_at ? new Date(d.updated_at).toLocaleDateString() : "—",
          ),
          el("td", {},
            el("div", { class: "cell-actions" },
              el("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => inspector.open(d.mcp_name, d) }, "Inspect"),
              el("button", { type: "button", class: "btn btn-secondary btn-sm", onclick: () => openEdit(d) }, "Edit"),
              el("button", { type: "button", class: "btn btn-danger btn-sm", onclick: () => del(d.mcp_name) }, "Delete"),
            ),
          ),
        );
        rows.appendChild(tr);
      }
    }

    function setLoading() {
      rows.innerHTML = "";
      rows.appendChild(el("tr", {}, el("td", { colspan: 7 }, spinnerEl("Loading servers from Toolhub…"))));
      if (countEl) countEl.textContent = "…";
    }

    function renderLoadError(e) {
      rows.innerHTML = "";
      rows.appendChild(el("tr", {}, el("td", { colspan: 7 }, renderErrorBox(e))));
      if (countEl) countEl.textContent = "!";
    }

    function clearModalErrors() {
      modalForm.querySelectorAll("[data-field-error]").forEach((n) => n.remove());
      modalForm.querySelectorAll(".is-invalid").forEach((n) => n.classList.remove("is-invalid"));
      if (modalMsg) modalMsg.textContent = "";
    }

    function showModalFieldError(name, message) {
      const input = modalForm.elements[name];
      if (!input) return;
      input.classList.add("is-invalid");
      const wrap = input.closest(".field");
      if (!wrap) return;
      let err = wrap.querySelector("[data-field-error]");
      if (!err) {
        err = el("span", { class: "field-error", dataset: { fieldError: "" } });
        wrap.appendChild(err);
      }
      err.textContent = message;
    }

    function resetForm() {
      modalForm.reset();
      clearModalErrors();
      setMsg(probeMsg, "");
      modalForm.elements["__mode"].value = "add";
      modalForm.elements["__original_name"].value = "";
      modalForm.elements["mcp_name"].readOnly = false;
      modalTitle.textContent = "Add MCP server";
    }

    function openAdd() {
      resetForm();
      modal.showModal();
      modalForm.elements["base_url"]?.focus();
    }

    function openEdit(d) {
      resetForm();
      modalTitle.textContent = "Edit MCP server";
      modalForm.elements["__mode"].value = "edit";
      modalForm.elements["__original_name"].value = d.mcp_name || "";
      modalForm.elements["mcp_name"].value = d.mcp_name || "";
      // Use readOnly (NOT disabled) so FormData always submits mcp_name.
      modalForm.elements["mcp_name"].readOnly = true;
      modalForm.elements["display_name"].value = d.display_name || "";
      modalForm.elements["base_url"].value = d.base_url || "";
      modalForm.elements["tags"].value = (d.tags || []).join(", ");
      modalForm.elements["provider"].value = d.provider || "";
      modalForm.elements["description"].value = d.description || "";
      modalForm.elements["docs_url"].value = d.docs_url || "";
      modalForm.elements["homepage_url"].value = d.homepage_url || "";
      modalForm.elements["protocol_version"].value = d.protocol_version || "";
      modalForm.elements["auth_status"].value = d.auth_status || "";
      modalForm.elements["auth_methods"].value = d.auth_methods || "";
      modalForm.elements["health_status"].value = d.health_status || "";
      modalForm.elements["verified"].checked = d.verified === true;
      modalForm.elements["capabilities"].value = d.capabilities ? JSON.stringify(d.capabilities, null, 2) : "";
      modalForm.elements["updated_at"].value = d.updated_at || "";
      modal.showModal();
    }

    function closeModal() {
      if (modal.open) modal.close();
      resetForm();
    }

    // Probe MCP server (2026-07-28 stateless + 2025-11-25 legacy fallback)
    probeBtn?.addEventListener("click", async () => {
      const url = String(modalForm.elements["base_url"]?.value || "").trim();
      if (!url) {
        showModalFieldError("base_url", "Enter an http(s) MCP endpoint URL first.");
        return;
      }
      clearModalErrors();
      probeBtn.disabled = true;
      setMsg(probeMsg, "Probing MCP server (2026-07-28)…");
      const { status, data } = await jsend("/api/search/admin/probe", { url }, "POST");
      probeBtn.disabled = false;

      if (status !== 200 || !data) {
        setMsg(probeMsg, data?.message || "Probe request failed.", "err");
        return;
      }

      if (data.ok) {
        if (data.protocolVersion) modalForm.elements["protocol_version"].value = data.protocolVersion;
        if (data.authStatus) modalForm.elements["auth_status"].value = data.authStatus;
        if (data.authMethods) modalForm.elements["auth_methods"].value = data.authMethods;
        modalForm.elements["health_status"].value = "healthy";

        const infoName = data.serverInfo?.title || data.serverInfo?.name;
        if (infoName && !modalForm.elements["display_name"].value.trim()) {
          modalForm.elements["display_name"].value = infoName;
        }
        if (data.serverInfo?.name && !modalForm.elements["mcp_name"].value.trim() && !modalForm.elements["mcp_name"].readOnly) {
          const slug = data.serverInfo.name.toLowerCase().replace(/[^a-z0-9._/-]+/g, "-").replace(/^-+|-+$/g, "");
          if (slug) modalForm.elements["mcp_name"].value = slug;
        }
        if (Array.isArray(data.tools)) {
          modalForm.elements["capabilities"].value = JSON.stringify({ tools: data.tools }, null, 2);
        }
        setMsg(
          probeMsg,
          `Discovered via ${data.transportMode} (${data.latencyMs}ms) · ${data.tools?.length ?? 0} tool${data.tools?.length === 1 ? "" : "s"} populated.`,
          "ok",
        );
      } else if (data.authStatus === "required") {
        modalForm.elements["auth_status"].value = "required";
        if (data.authMethods) modalForm.elements["auth_methods"].value = data.authMethods;
        setMsg(probeMsg, `Server reachable (${data.latencyMs}ms) and requires auth (${data.authMethods || "bearer"}).`, "ok");
      } else {
        setMsg(probeMsg, data.error || "Could not probe MCP endpoint.", "err");
      }
    });

    formatJsonBtn?.addEventListener("click", () => {
      const area = modalForm.elements["capabilities"];
      if (!area || !area.value.trim()) return;
      try {
        area.value = JSON.stringify(JSON.parse(area.value), null, 2);
        area.classList.remove("is-invalid");
        area.closest(".field")?.querySelector("[data-field-error]")?.remove();
      } catch (err) {
        showModalFieldError("capabilities", `Invalid JSON: ${err.message}`);
      }
    });

    async function del(name) {
      if (!name) return;
      const ok = await confirmAction({
        title: `Delete "${name}"?`,
        desc: "This removes the server and its indexed tools from Toolhub immediately.",
        okLabel: "Delete server",
        danger: true,
      });
      if (!ok) return;

      setMsg(msgEl, `Deleting ${name}…`);
      const { status, data } = await jdel(`/api/search/admin?name=${encodeURIComponent(name)}`);
      if (status === 200) {
        setMsg(msgEl, `Deleted ${name}.`, "ok");
        toast(`Deleted ${name}.`, "ok");
        await reload(false);
      } else {
        const e = envelopeToErrorState(status, data);
        const txt = `Delete failed: ${e.message}${e.upstreamMessage ? ` (${e.upstreamMessage})` : ""}`;
        setMsg(msgEl, txt, "err");
        toast(txt, "err");
      }
    }

    async function reload(isInitial = false) {
      if (isInitial) setLoading();
      else setMsg(msgEl, "Reloading index…");

      const { status, data } = await jget("/api/search/admin");
      if (status === 200 && data) {
        // Toolhub GET /admin/dump returns { servers, generated_at, count }
        docs = Array.isArray(data) ? data : (data.servers || data.documents || data.items || []);
        if (!isInitial) setMsg(msgEl, `Loaded ${docs.length} server${docs.length === 1 ? "" : "s"}.`, "ok");
        rerender();
      } else {
        const e = envelopeToErrorState(status, data);
        renderLoadError(e);
        if (!isInitial) setMsg(msgEl, `Reload failed: ${e.message}`, "err");
      }
    }

    async function doReindex() {
      if (!docs.length) {
        toast("Nothing to reindex — index is empty.", "err");
        return;
      }
      const ok = await confirmAction({
        title: `Reindex all ${docs.length} server${docs.length === 1 ? "" : "s"}?`,
        desc: "Toolhub will rebuild fresh server and tool indexes from the current catalog and swap them atomically.",
        okLabel: "Reindex all",
        danger: false,
      });
      if (!ok) return;

      setMsg(msgEl, `Reindexing ${docs.length} server${docs.length === 1 ? "" : "s"}…`);
      const { status, data } = await jsend("/api/search/admin/reindex", { documents: docs }, "POST");
      if (status === 200) {
        setMsg(msgEl, `Reindexed ${data?.indexed ?? docs.length} server(s).`, "ok");
        toast("Reindex complete.", "ok");
      } else {
        const e = envelopeToErrorState(status, data);
        const txt = `Reindex failed: ${e.message}${e.upstreamMessage ? ` (${e.upstreamMessage})` : ""}`;
        setMsg(msgEl, txt, "err");
        toast(txt, "err");
      }
    }

    modalForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearModalErrors();
      const fd = new FormData(modalForm);

      const mcpName = String(fd.get("mcp_name") || fd.get("__original_name") || "").trim().toLowerCase();
      const displayName = String(fd.get("display_name") || "").trim();
      if (!/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(mcpName)) {
        showModalFieldError("mcp_name", "Use lowercase alphanumeric, dots, dashes, underscores, or slashes.");
        return;
      }
      if (!displayName) {
        showModalFieldError("display_name", "Display name is required.");
        return;
      }

      let capabilitiesValue;
      const capRaw = String(fd.get("capabilities") || "").trim();
      if (capRaw) {
        try {
          capabilitiesValue = JSON.parse(capRaw);
          if (!capabilitiesValue || typeof capabilitiesValue !== "object" || Array.isArray(capabilitiesValue)) {
            showModalFieldError("capabilities", "Capabilities must be a JSON object (e.g. {\"tools\": [...]}).");
            return;
          }
        } catch (err) {
          showModalFieldError("capabilities", `Invalid JSON: ${err.message}`);
          return;
        }
      }

      const str = (k) => {
        const v = String(fd.get(k) || "").trim();
        return v || undefined;
      };

      const doc = {
        mcp_name: mcpName,
        display_name: displayName,
        tags: String(fd.get("tags") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 20),
        provider: str("provider"),
        description: str("description"),
        docs_url: str("docs_url"),
        homepage_url: str("homepage_url"),
        base_url: str("base_url"),
        protocol_version: str("protocol_version"),
        auth_status: str("auth_status"),
        auth_methods: str("auth_methods"),
        health_status: str("health_status"),
        verified: modalForm.elements["verified"]?.checked === true,
        capabilities: capabilitiesValue,
        updated_at: str("updated_at") || new Date().toISOString(),
      };

      const submitBtn = $("[data-admin-submit]", modalForm);
      if (submitBtn) submitBtn.disabled = true;
      const { status, data } = await jsend("/api/search/admin", { documents: [doc] }, "POST");
      if (submitBtn) submitBtn.disabled = false;

      if (status === 200) {
        closeModal();
        setMsg(msgEl, `Saved ${doc.mcp_name}.`, "ok");
        toast(`Saved ${doc.mcp_name}.`, "ok");
        await reload(false);
      } else {
        const err = envelopeToErrorState(status, data);
        if (modalMsg) modalMsg.textContent = `${err.message}${err.upstreamMessage ? ` — ${err.upstreamMessage}` : ""}`;
      }
    });

    addBtns.forEach((b) => b.addEventListener("click", openAdd));
    reindexBtn?.addEventListener("click", doReindex);
    refreshBtn?.addEventListener("click", () => reload(false));
    filterInput?.addEventListener("input", () => {
      filterQuery = filterInput.value.trim();
      rerender();
    });
    closeBtns.forEach((b) => b.addEventListener("click", closeModal));
    modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });

    $$("th.sortable").forEach((th) => {
      const toggleSort = () => {
        const key = th.dataset.sort;
        if (sortState.key === key) sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
        else { sortState.key = key; sortState.dir = "asc"; }
        syncSortHeaders();
        rerender();
      };
      th.addEventListener("click", toggleSort);
      th.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSort(); }
      });
    });

    syncSortHeaders();
    reload(true);
  }
  initSearchAdmin();
})();
