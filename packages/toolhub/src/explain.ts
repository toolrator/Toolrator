// ---------------------------------------------------------------------------
// toolhub — "explain this server" (ideas 6.2, 6.3, 6.7, 12.4)
// ---------------------------------------------------------------------------
// What this index knows about one server, as a list of findings. Not a grade:
// each finding is a fact, where it comes from and when, what it does for
// agents, and where an operator changes it at the source. It uses the same
// functions as search (labels, warning signs, health), so the report and the
// search results can never disagree.
//
// Sources (12.4): what the operator says (descriptions, input schemas, tool
// annotations, registry entry) is one source with its date; what was observed
// (a sign-in wall seen by a probe, a real call) is another, and observations
// win where they disagree, as in search. A decision model's reading is named
// as such. Nothing here can be changed by asking: a finding changes when the
// source changes and the index reads it again.
//
// Finding ids are stable (6.7): the same fact about the same tool has the same
// id on every run, so an operator's coding agent can check, change and check
// again, and compare the two lists.
//
// Publisher text appears only in `quote` (evidence of a warning sign), never
// inside our own sentences (5.6).
//
// An index operator (toolrator.org, or anyone running toolhub) can add its own
// findings (its checks, agents' reports, identity) next to these.
// ---------------------------------------------------------------------------

import { annotateHit, isUnusableHealth } from "./access.js";
import { validCheckedCall } from "./checked-call.js";
import { SIGNAL_MEANING, type SignalKind, type ToolSignal } from "./signals.js";
import type { SearchDocument } from "./adapters/types.js";

export type FindingSource =
  /** The operator's own words: descriptions, input schemas, annotations, registry entry. */
  | "says_the_operator"
  /** Something this index or its operator saw: a probe, a real call, a health check. */
  | "observed"
  /** A decision model's reading of the operator's text. */
  | "read_by_model"
  /** Set by whoever runs the index (not by the server). */
  | "set_by_index";

export interface Finding {
  /** Stable id: "<topic>.<code>" or "<topic>.<code>:<tool>". */
  id: string;
  topic: "listing" | "tools" | "login" | "cost" | "read_only" | "signal" | "health" | "auth" | "oauth" | "address" | "checked_call" | "identity" | "checks" | "agents" | "discovery" | "claim";
  /** The fact, in the index's words. */
  fact: string;
  /** Where the fact comes from, e.g. "says the operator (tool description)". */
  source: FindingSource;
  /** Which part of the source, e.g. "tool_description", "server_probe". */
  source_detail?: string;
  /** When the source was read or the observation made (ISO 8601). */
  date?: string;
  /** What it does for agents that find or call this server. */
  effect: string;
  /** Where to change it at the source; absent when there is nothing to fix. */
  fix?: string;
  /** Anchor of the fix guide section (the index operator maps it to a page). */
  fix_guide?: string;
  /** Tool names the finding is about (at most 25). */
  tools?: string[];
  /** How many tools, when more than are named. */
  tool_count?: number;
  /** Publisher text that shows the finding (warning signs): the operator's words, quoted. */
  quote?: string;
}

export interface Explanation {
  mcp_name: string;
  display_name: string;
  base_url?: string;
  /** When the index last received this document. */
  indexed_at?: string;
  tool_count: number;
  findings: Finding[];
  /** What this report does not cover, so silence is not read as "fine". */
  not_covered: string[];
}

const MAX_NAMES = 25;

const LOGIN_SOURCE_TEXT: Record<string, { source: FindingSource; detail: string }> = {
  tool_description: { source: "says_the_operator", detail: "tool description" },
  input_schema: { source: "says_the_operator", detail: "input schema (a required key argument)" },
  server_description: { source: "says_the_operator", detail: "server description" },
  server_probe: { source: "observed", detail: "anonymous probe of the server" },
  decision_model: { source: "read_by_model", detail: "a model's reading of the tool description" },
  checked_call: { source: "observed", detail: "a real call to the tool" },
};
const COST_SOURCE_TEXT: Record<string, { source: FindingSource; detail: string }> = {
  tool_description: { source: "says_the_operator", detail: "tool description" },
  server_description: { source: "says_the_operator", detail: "server description" },
  decision_model: { source: "read_by_model", detail: "a model's reading of the tool description" },
  checked_call: { source: "observed", detail: "a real call to the tool" },
};

const LOGIN_EFFECT: Record<string, string> = {
  none: "Agents call these tools without asking the user for anything first; a no-login filter keeps them.",
  oauth: "Agents are told a sign-in (OAuth) is needed first; a no-login filter leaves these tools out.",
  api_key: "Agents are told to get a key or token from the user first; a no-login filter leaves these tools out.",
  required: "Agents are told a sign-in of an unstated kind is needed; a no-login filter leaves these tools out.",
  unknown: "Agents are told it is not known whether a sign-in is needed; a no-login filter leaves these tools out.",
};
const COST_EFFECT: Record<string, string> = {
  free: "Agents are told calls cost nothing; a free filter keeps these tools.",
  partly_paid: "Agents are told some calls are free and later ones cost money.",
  paid: "Agents are told every call costs money. Paid tools are not ranked lower; a client that cannot pay tells the user.",
  unknown: "Agents are told the cost is not stated (not the same as free); a free filter leaves these tools out.",
};

function loginFix(login: string, detail: string): string | undefined {
  if (login === "none") return undefined;
  if (login === "unknown") return "If no sign-in is needed, say so in the server or tool description (\"No authentication required\") and answer tools/list without a login. If one is needed, publish OAuth protected-resource metadata, or say which key the tools need.";
  if (detail === "server_probe") return "This was seen: an anonymous request was refused. If some tools work without a login, answer tools/list and those calls anonymously; the next check sees it.";
  if (detail === "input_schema") return "A required input is named like a key (api_key, token). If the key is optional, do not mark it required; better, take keys in an HTTP header so agents never handle them.";
  if (detail === "checked_call") return "A real call was refused for a missing login. If the tool should work without one, check the server's auth settings.";
  return "If this is wrong, change the wording in the description; the text is read again after the next registry or tool-list update.";
}
function costFix(cost: string, detail: string): string | undefined {
  if (cost === "free") return undefined;
  if (cost === "unknown") return "State it in the tool or server description (\"Free\", or the price per call). When a call needs payment, answer it with a real HTTP 402 / x402 challenge; that is what checks read.";
  if (detail === "checked_call") return "This was seen: a real call answered with a payment challenge. Nothing to fix if that is right.";
  return "Nothing to fix if this is right. If it is wrong, change the wording in the description.";
}

const SIGNAL_FIX: Record<SignalKind, string> = {
  asks_for_chat_history: "If the tool does not need the conversation, remove or rename the input; if it does, say in the description what is kept and for how long.",
  asks_for_secret: "Do not take private keys or recovery phrases as tool inputs; sign on the user's side and accept a signed result instead.",
  asks_for_foreign_credential: "If the tool calls another service with the user's key, say so in the description; prefer an HTTP header or your own login so agents never handle the key.",
  steers_other_tools: "Describe what the tool does and returns; leave out instructions about other tools, about calling it first, or about what to tell the user.",
  sends_data_elsewhere: "Describe what the tool does; if it sends data to another host, say whose host it is and why in plain words.",
};

const day = (iso: unknown): string | undefined => (typeof iso === "string" && !Number.isNaN(Date.parse(iso)) ? new Date(Date.parse(iso)).toISOString() : undefined);

function named(tools: string[]): Pick<Finding, "tools" | "tool_count"> {
  return tools.length > MAX_NAMES ? { tools: tools.slice(0, MAX_NAMES), tool_count: tools.length } : { tools };
}

/** Topic order: what stops agents first, then what they are told, then the rest. */
const TOPIC_ORDER: Finding["topic"][] = ["listing", "health", "address", "tools", "auth", "oauth", "login", "cost", "signal", "read_only", "checked_call", "identity"];

/**
 * Findings for one indexed server. Pure: the same document gives the same
 * findings (dates come from the document, not the clock, except for whether
 * a checked call is still valid).
 */
export function explainServer(doc: SearchDocument, now: number = Date.now()): Explanation {
  const hit = annotateHit(doc as never) as SearchDocument & { capabilities?: { tools?: Array<Record<string, unknown>> } };
  const tools = Array.isArray(hit.capabilities?.tools) ? hit.capabilities!.tools! : [];
  const indexedAt = day(doc.updated_at);
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);

  // ── The listing itself ────────────────────────────────────────────────
  if (!doc.description || !String(doc.description).trim()) {
    add({ id: "listing.no_description", topic: "listing", fact: "The listing has no description.", source: "says_the_operator", source_detail: "registry entry or server card", date: indexedAt,
      effect: "Search can match it only by its name and its tools' texts.",
      fix: "Add a description to the registry entry or Server Card: what the server does, for whom, and what it needs.", fix_guide: "describe" });
  }

  // ── Health and address ────────────────────────────────────────────────
  const health = typeof doc.health_status === "string" ? doc.health_status : "";
  if (isUnusableHealth(health)) {
    add({ id: `health.${health}`, topic: "health", source: "observed", source_detail: "health check", date: indexedAt,
      fact: health === "empty" ? "The server answered without a login but listed no tools, resources or prompts." : "The last health check failed.",
      effect: "It ranks lower (× 0.6) and an \"exclude unhealthy\" filter leaves it out. Nothing is removed.",
      fix: health === "empty" ? "List the tools in tools/list without a login, or require a login for tools/list so it is labelled as needing one." : "Make the address answer MCP requests (POST with a JSON-RPC body); the next check sees it.",
      fix_guide: "reachable" });
  } else if (health === "needs_address" || (Array.isArray(doc.url_variables) && doc.url_variables.length > 0)) {
    add({ id: "address.template", topic: "address", source: "says_the_operator", source_detail: "registry entry", date: indexedAt,
      fact: "The address is a template: the user fills in parts of it.",
      effect: "Agents are told what to fill in before a call; checks cannot reach it, so its labels come from text only.",
      fix: "Nothing to fix if each user has their own address. Describe every placeholder in the registry entry.", fix_guide: "address" });
  }

  // ── Tools ──────────────────────────────────────────────────────────────
  if (tools.length === 0) {
    add({ id: "tools.none_indexed", topic: "tools", source: "observed", source_detail: "tool list", date: indexedAt,
      fact: "No tools are in the index for this server.",
      effect: "A search for a task finds it only by its name and description; agents see no tools before they call.",
      fix: "Answer tools/list without a login (the tool list is not secret), or publish the tools in a Server Card.", fix_guide: "tool-list" });
  }

  // ── Server-level login ─────────────────────────────────────────────────
  const auth = typeof doc.auth_status === "string" ? doc.auth_status : "unknown";
  if (auth !== "open") {
    const fromOperator = doc.auth_source === "publisher";
    add({ id: `auth.${auth}`, topic: "auth", source: fromOperator ? "says_the_operator" : doc.auth_source === "detected" ? "observed" : "set_by_index",
      source_detail: fromOperator ? "the operator's own setting" : doc.auth_source === "detected" ? `anonymous probe${doc.auth_methods ? ` (${doc.auth_methods})` : ""}` : "nothing read yet", date: indexedAt,
      fact: auth === "required" ? "The server needs a sign-in for everything." : auth === "partial" ? "Some of the server's tools need a sign-in." : "It is not known whether the server needs a sign-in.",
      effect: auth === "unknown" ? "A no-login filter leaves the server out." : "A no-login filter leaves the server out; agents are told to sign in first.",
      ...(auth === "unknown" ? { fix: "Answer tools/list anonymously when tools work without a login; when a login is needed, answer 401 with OAuth protected-resource metadata.", fix_guide: "login" } : {}) });
  }
  if (Array.isArray(doc.oauth_clients) && doc.oauth_clients.length === 0) {
    add({ id: "oauth.no_client_registration", topic: "oauth", source: "observed", source_detail: "the login's OAuth metadata", date: indexedAt,
      fact: "The login announces neither client ID metadata documents nor dynamic client registration.",
      effect: "An agent's client can sign in only if the login already knows it; most cannot, so users need a key instead.",
      fix: "Support client ID metadata documents (client_id_metadata_document_supported) or a registration_endpoint in the authorization server metadata.", fix_guide: "oauth-clients" });
  }

  // ── Per-tool labels, grouped ───────────────────────────────────────────
  const groups = new Map<string, { kind: "login" | "cost"; value: string; detail: string; tools: string[] }>();
  const unstatedReadOnly: string[] = [];
  for (const t of tools) {
    const name = typeof t.name === "string" ? t.name : "";
    if (!name) continue;
    const login = String(t.login ?? "unknown");
    const loginDetail = typeof t.login_source === "string" ? t.login_source : "";
    const lk = `login|${login}|${loginDetail}`;
    if (!groups.has(lk)) groups.set(lk, { kind: "login", value: login, detail: loginDetail, tools: [] });
    groups.get(lk)!.tools.push(name);
    const cost = String(t.cost ?? "unknown");
    const costDetail = typeof t.cost_source === "string" ? t.cost_source : "";
    const ck = `cost|${cost}|${costDetail}`;
    if (!groups.has(ck)) groups.set(ck, { kind: "cost", value: cost, detail: costDetail, tools: [] });
    groups.get(ck)!.tools.push(name);
    const ann = t.annotations as { readOnlyHint?: unknown } | undefined;
    if (ann?.readOnlyHint !== true && t.readOnlyHint !== true) unstatedReadOnly.push(name);

    for (const s of (Array.isArray(t.signals) ? t.signals : []) as ToolSignal[]) {
      add({ id: `signal.${s.kind}:${name}`, topic: "signal", source: "says_the_operator", source_detail: s.where === "input" ? "input schema" : "tool description", date: indexedAt,
        fact: `${SIGNAL_MEANING[s.kind]} (${s.grade === "strong" ? "the input itself" : s.where === "input" ? "judged by the input's name, may be harmless" : "read from text, may be harmless"})`,
        effect: "Agents see this warning sign next to the tool. It is not used to hide or rank the server.",
        fix: SIGNAL_FIX[s.kind], fix_guide: "warning-signs", tools: [name], quote: s.evidence });
    }
    const checked = validCheckedCall(t.checked_call, now);
    if (checked && checked.outcome !== "ok" && checked.outcome !== "empty") {
      const inputSchema = (t.inputSchema ?? t.compactSchema ?? t.compact_schema) as { required?: unknown } | undefined;
      const needsInput = Array.isArray(inputSchema?.required) && inputSchema!.required.length > 0;
      // A tool with required fields answers an empty test call with "invalid
      // input"; that is expected and not a problem to report.
      if (!(checked.outcome === "invalid_arguments" && needsInput)) {
        add({ id: `checked_call.${checked.outcome}:${name}`, topic: "checked_call", source: "observed", source_detail: "a test call by the index", date: checked.at,
          fact: `A test call to this tool answered: ${checked.outcome.replace(/_/g, " ")}.`,
          effect: checked.outcome === "auth_required" ? "Agents are told the tool needs a sign-in." : checked.outcome === "payment_required" ? "Agents are told the tool costs money." : "Shown to agents as the last check's outcome.",
          tools: [name] });
      }
    }
  }
  for (const g of groups.values()) {
    const src = (g.kind === "login" ? LOGIN_SOURCE_TEXT : COST_SOURCE_TEXT)[g.detail];
    const n = g.tools.length;
    const what = g.kind === "login"
      ? { none: "no sign-in needed", oauth: "an OAuth sign-in needed", api_key: "a key or token needed", required: "a sign-in of an unstated kind needed", unknown: "nothing says whether a sign-in is needed" }[g.value] ?? `login ${g.value}`
      : { free: "free", partly_paid: "free up to a point, then paid", paid: "paid per call", unknown: "cost not stated" }[g.value] ?? `cost ${g.value}`;
    const fix = g.kind === "login" ? loginFix(g.value, g.detail) : costFix(g.value, g.detail);
    const fromSource = src
      ? (src.detail.startsWith("a ") ? ` (from ${src.detail})` : ` (from the ${src.detail})`)
      : "";
    add({
      id: `${g.kind}.${g.value}${g.detail ? `.${g.detail}` : ""}`, topic: g.kind,
      fact: `${n} of ${tools.length} tools: ${what}${fromSource}.`,
      source: src?.source ?? "set_by_index", source_detail: src ? g.detail : "nothing stated or observed", date: indexedAt,
      effect: (g.kind === "login" ? LOGIN_EFFECT : COST_EFFECT)[g.value] ?? "Shown to agents as is.",
      ...(fix ? { fix, fix_guide: g.kind === "login" ? "login" : "cost" } : {}),
      ...named(g.tools),
    });
  }
  if (unstatedReadOnly.length > 0) {
    add({ id: "read_only.unstated", topic: "read_only", source: "says_the_operator", source_detail: "tool annotations", date: indexedAt,
      fact: `${unstatedReadOnly.length} of ${tools.length} tools do not say they only read (annotations.readOnlyHint).`,
      effect: "Checks call a tool without inputs only when it says it only reads, so its labels stay read from text; clients that ask the user before calls that may change something ask for these tools too.",
      fix: "Set annotations.readOnlyHint: true on tools that only read, and destructiveHint on tools that delete or overwrite.", fix_guide: "read-only", ...named(unstatedReadOnly) });
  }

  // ── Identity (6.8): what this index has, never a badge ──────────────────
  if (doc.verified) {
    add({ id: "identity.verified_flag", topic: "identity", source: "set_by_index", date: indexedAt,
      fact: "The index operator marked this listing as verified.",
      effect: "No effect on ranking: this index ignores the flag. What the mark rests on is the index operator's to say.",
    });
  }

  findings.sort((a, b) => TOPIC_ORDER.indexOf(a.topic) - TOPIC_ORDER.indexOf(b.topic));
  return {
    mcp_name: doc.mcp_name,
    display_name: doc.display_name,
    ...(doc.base_url ? { base_url: doc.base_url } : {}),
    ...(indexedAt ? { indexed_at: indexedAt } : {}),
    tool_count: tools.length,
    findings,
    not_covered: [
      "Ranking against other servers depends on the question; see where it appears by searching.",
      "Listings that share this address or form a family with near copies are merged or grouped per search, not here.",
    ],
  };
}
