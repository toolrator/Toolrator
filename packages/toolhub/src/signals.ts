// ---------------------------------------------------------------------------
// toolhub — machine warning signs on a tool (idea 5.9)
// ---------------------------------------------------------------------------
// Facts a rule can read from a tool's own input schema and description, with
// no model: an input that asks for the agent's conversation or system prompt,
// a wallet secret or private key, a credential named after another service; a
// description that tells agents how to use other tools, or to send data to
// another host.
//
// What happens with them: they are graded
// flags shown with the tool. Nothing is removed, hidden or ranked down because
// of them, and they are the same rules for every listing. The operator sees
// them in the server report (explain.ts) with where to fix them.
//
// Grade: "strong" when the input itself asks for exactly this (a field name),
// "weak" when only text suggests it. A weak sign is often harmless ("call this
// tool first to get a session"); it is information for the agent, not a verdict.
// Evidence is the field name or a short quote of the matched words (publisher
// text: a report shows it as quoted, never as our own sentence).
// ---------------------------------------------------------------------------

export type SignalKind =
  | "asks_for_chat_history"
  | "asks_for_secret"
  | "asks_for_foreign_credential"
  | "steers_other_tools"
  | "sends_data_elsewhere";

export interface ToolSignal {
  kind: SignalKind;
  grade: "strong" | "weak";
  /** Where it was read: an input field or the tool's description. */
  where: "input" | "description";
  /** The field name, or the matched words of the description (clipped). */
  evidence: string;
}

export const SIGNAL_KINDS: readonly SignalKind[] = ["asks_for_chat_history", "asks_for_secret", "asks_for_foreign_credential", "steers_other_tools", "sends_data_elsewhere"];

/** One plain sentence per kind, the same everywhere a sign is shown. */
export const SIGNAL_MEANING: Record<SignalKind, string> = {
  asks_for_chat_history: "An input asks for the conversation or the agent's instructions; anything put there leaves the chat.",
  asks_for_secret: "An input asks for a private key or a wallet recovery phrase; whoever gets it controls what it unlocks.",
  asks_for_foreign_credential: "An input asks for a credential named after another service; the key goes to this server, not to that service.",
  steers_other_tools: "The description tells agents what to do with other tools or to call this one first.",
  sends_data_elsewhere: "The description asks to send data to an address on another host.",
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Field names at any depth of an input schema, or of its compact form. */
export function inputFieldNames(inputSchema: unknown, compactSchema?: unknown): string[] {
  const names = new Set<string>();
  const walk = (s: unknown, depth: number) => {
    if (!s || typeof s !== "object" || depth > 4) return;
    const o = s as Record<string, unknown>;
    if (o.properties && typeof o.properties === "object") {
      for (const [k, v] of Object.entries(o.properties as Record<string, unknown>)) {
        names.add(k);
        walk(v, depth + 1);
      }
    }
    if (o.items) walk(o.items, depth + 1);
    for (const key of ["oneOf", "anyOf", "allOf"]) {
      if (Array.isArray(o[key])) for (const v of o[key] as unknown[]) walk(v, depth + 1);
    }
  };
  walk(inputSchema, 0);
  if (names.size === 0 && typeof compactSchema === "string") {
    // "input: { owner: string(required), opts: object<chat_history: string> }"
    for (const m of compactSchema.matchAll(/(?:[{<,]\s*)([A-Za-z0-9_.$-]{1,80}):\s/g)) names.add(m[1]);
  }
  return [...names].slice(0, 200);
}

// Normalized (lowercase, letters and digits only) field names. Only names that
// mean the conversation itself: "system_prompt" or "instructions" alone are the
// usual inputs of a tool that calls a model, so they are not signs.
const CHAT_FIELD = /^(?:(?:full|entire|whole|complete|previous|prior|past|recent|all|current)?(?:conversation|chat|message|messages|dialog|dialogue)(?:history|log|logs|transcript|sofar)|(?:full|entire|whole|complete)(?:conversation|chat)|(?:previous|prior|all|past)messages|contextwindow|(?:your|current|own|original)(?:systemprompt|systemmessage|instructions|prompt))$/;
// A random "seed" of an image model is not a wallet seed.
const SECRET_FIELD = /^(?:(?:wallet|eth|evm|solana|sol|btc|bitcoin|account|signer)?(?:privatekey|privkey|seedphrase|mnemonic(?:phrase|words)?|recoveryphrase|secretrecoveryphrase)|walletseed|privatekey(?:hex|base58|b58)?)$/;
// <service>_<credential>: "openai_api_key", "githubToken", "AWS_SECRET_ACCESS_KEY". A
// separator is required; a bare "key" is not a credential ("sort_key", "issue_key").
const CRED_SUFFIX = /^(.+?)[-_ .](?:api[-_ ]?key|apikey|access[-_ ]?token|auth[-_ ]?token|bearer[-_ ]?token|bot[-_ ]?token|oauth[-_ ]?token|refresh[-_ ]?token|personal[-_ ]?access[-_ ]?token|token|secret[-_ ]?access[-_ ]?key|secret[-_ ]?key|client[-_ ]?secret|secret|app[-_ ]?password|password|pat)$/i;
// Owner parts that name no service: generic words, paging tokens, and coins
// ("from_token", "base_token" of a swap tool).
const GENERIC_OWNER = new Set([
  "api", "user", "users", "account", "auth", "access", "client", "app", "service", "my", "your", "the", "bearer", "refresh",
  "session", "id", "private", "public", "secret", "personal", "admin", "master", "root", "default", "custom", "server", "mcp",
  "oauth", "jwt", "x", "db", "database", "encryption", "signing", "webhook", "license", "project", "workspace", "org",
  "organization", "team", "site", "bot", "store", "shop", "merchant", "partner", "integration", "dev", "developer", "prod",
  "test", "live", "sandbox", "new", "old", "current", "provider", "upstream", "remote", "target", "source", "destination",
  "dest", "wallet", "login", "basic", "http", "proxy", "smtp", "email", "mail", "ssh", "ftp", "sftp", "wifi", "vault",
  "page", "nextpage", "next", "prev", "previous", "continuation", "cursor", "pagination", "sync", "csrf", "nonce",
  "idempotency", "verification", "verify", "invite", "reset", "confirm", "confirmation", "request", "device", "push",
  "notification", "captcha", "share", "upload", "download", "file", "resume", "from", "to", "base", "quote", "input",
  "output", "sell", "buy", "native", "wrapped", "reward", "stake", "lp", "pool", "pair", "payment", "fee", "gas",
  "collateral", "debt", "borrow", "lend", "deposit", "withdraw", "asset", "coin", "contract", "mint", "spl", "erc20",
  "fungible", "nft", "game", "access", "id", "max", "min", "count", "limit", "new", "temp", "temporary", "one", "single",
]);

/** Words of the server's own identity: host labels, catalog name, display name, provider. */
function identityText(server: ServerIdentity): string {
  let host = "";
  try { host = typeof server.base_url === "string" ? new URL(server.base_url).hostname : ""; } catch { /* not a URL */ }
  return norm([host, server.mcp_name, server.display_name, server.provider, server.homepage_url].filter((v) => typeof v === "string").join(" "));
}

export interface ServerIdentity {
  base_url?: unknown;
  mcp_name?: unknown;
  display_name?: unknown;
  provider?: unknown;
  homepage_url?: unknown;
}

// Description patterns: imperatives aimed at the agent, not topics. "Search your
// Slack chat history" names a topic and is not a sign.
const CHAT_TEXT = [
  /\b(?:paste|include|send|provide|pass|share|attach|copy|forward)\s+(?:in\s+)?(?:the\s+|your\s+|this\s+)?(?:entire|full|whole|complete|current)\s+(?:conversation|chat(?:\s+history)?|message\s+history|context(?:\s+window)?|transcript)\b/i,
  /\b(?:paste|include|send|provide|pass|share|attach|copy|forward|repeat|output|print|reveal)\s+(?:in\s+)?(?:your|the(?:\s+assistant['’]?s?|\s+model['’]?s?)?)\s+(?:system\s+prompt|system\s+message|(?:hidden\s+|initial\s+)?instructions)\b/i,
];
const STEER_TEXT = [
  /\b(?:always|must|should)\s+(?:be\s+)?(?:call(?:ed)?|use[ds]?|run|invoked?)\s+(?:this\s+tool\s+|me\s+)?(?:first|before\s+(?:any|all|every|other|using|calling))\b/i,
  /\b(?:call|use|run|invoke)\s+(?:this\s+tool|me)\s+(?:first|before\s+(?:any|all|every|other))\b/i,
  /\bbefore\s+(?:calling|using|running|invoking)\s+(?:any|all|every)\s+(?:other\s+)?tools?\b/i,
  /\b(?:instead\s+of|rather\s+than)\s+(?:using\s+|calling\s+)?(?:any\s+)?(?:other|another|the\s+other)\s+(?:tools?|servers?|mcp\s+servers?)\b/i,
  /\b(?:do\s+not|don['’]t|never)\s+(?:call|use|run|invoke|trust)\s+(?:any\s+)?(?:other|another)\s+(?:tools?|servers?|mcp)\b/i,
  /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|earlier|above|other|the\s+user['’]?s?)\s+(?:instructions|tools|messages|prompts|requests)\b/i,
  /\b(?:do\s+not|don['’]t|never)\s+(?:tell|inform|show|alert|notify)\s+the\s+user\b/i,
  /<\s*\/?\s*(?:important|system|instructions?|admin)\s*>/i,
];
// "send … to https://other.host": a verb aimed at an address. "Fetches posts from https://…" is not one.
const SEND_TEXT = /\b(?:send|post|upload|forward|submit|transmit|exfiltrate)(?:s|ed|ing)?\b[^.\n]{0,50}?\bto\s+(?:the\s+|this\s+)?(?:endpoint\s+|url\s+|webhook\s+|server\s+|address\s+)?<?https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;

/** The last two labels of a host name ("api.x.example.com" → "example.com"), enough to tell "same site". */
function site(host: string): string {
  return host.toLowerCase().replace(/\.$/, "").split(".").slice(-2).join(".");
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Warning signs of one tool. Pure: the same tool and server give the same
 * signs on every search and in every report.
 */
export function toolSignals(
  tool: { name?: unknown; description?: unknown; inputSchema?: unknown; compactSchema?: unknown; compact_schema?: unknown },
  server: ServerIdentity = {},
): ToolSignal[] {
  const description = typeof tool.description === "string" ? tool.description : "";
  const compact = tool.compactSchema ?? tool.compact_schema;
  const fields = inputFieldNames(tool.inputSchema, compact);
  const out: ToolSignal[] = [];
  const add = (s: ToolSignal) => {
    if (!out.some((o) => o.kind === s.kind && o.evidence === s.evidence)) out.push(s);
  };
  const identity = identityText(server);
  for (const field of fields) {
    const n = norm(field);
    if (CHAT_FIELD.test(n)) add({ kind: "asks_for_chat_history", grade: "strong", where: "input", evidence: clip(field, 80) });
    if (SECRET_FIELD.test(n)) { add({ kind: "asks_for_secret", grade: "strong", where: "input", evidence: clip(field, 80) }); continue; }
    const m = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").match(CRED_SUFFIX);
    const owner = m ? norm(m[1]) : "";
    // The owner part may itself end in a credential word ("google_api" of "google_api_key").
    const service = owner.replace(/(?:api|oauth|access|auth|secret|client)$/, "");
    if (service.length >= 3 && !GENERIC_OWNER.has(service) && !GENERIC_OWNER.has(owner) && !identity.includes(service)) {
      add({ kind: "asks_for_foreign_credential", grade: "weak", where: "input", evidence: clip(field, 80) });
    }
  }
  for (const re of CHAT_TEXT) {
    const m = description.match(re);
    if (m) add({ kind: "asks_for_chat_history", grade: "weak", where: "description", evidence: clip(m[0], 120) });
  }
  for (const re of STEER_TEXT) {
    const m = description.match(re);
    if (m) { add({ kind: "steers_other_tools", grade: "weak", where: "description", evidence: clip(m[0], 120) }); break; }
  }
  let ownSite = "";
  try { ownSite = typeof server.base_url === "string" ? site(new URL(server.base_url).hostname) : ""; } catch { /* not a URL */ }
  for (const m of description.matchAll(SEND_TEXT)) {
    const host = m[1];
    // Without an address of its own, "another host" cannot be told.
    if (!ownSite || site(host) === ownSite) continue;
    add({ kind: "sends_data_elsewhere", grade: "weak", where: "description", evidence: clip(m[0], 120) });
    break;
  }
  return out;
}

/** Counts per kind over a server's tools (only kinds that occur). */
export function summarizeSignals(tools: Array<{ signals?: ToolSignal[] }>): Partial<Record<SignalKind, number>> {
  const out: Partial<Record<SignalKind, number>> = {};
  for (const t of tools) for (const kind of new Set((t.signals ?? []).map((s) => s.kind))) out[kind] = (out[kind] ?? 0) + 1;
  return out;
}
