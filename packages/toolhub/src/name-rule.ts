// ---------------------------------------------------------------------------
// toolhub — the name rule (a name inside the question)
// ---------------------------------------------------------------------------
// "stripe create invoice": the agent names a service and a task. Keyword and
// vector ranking weigh "create invoice" against thousands of invoicing tools,
// and the service's own listing (often no readable tool list: its tools need a
// login) never reaches page 1. The whole-question name pass in the search
// service only fires when the question IS a name ("stripe").
//
// The rule, the same for every server:
//   1. A part of the question of 1 to 3 words that equals a server's name, or
//      that a server's name starts with, names that server.
//   2. It counts only when the rest of the question fits that server: at least
//      half of the rest's words (not filler, not a generic verb like "create")
//      are in the server's own name, description, tags or tool names. "linear
//      regression calculator" does not bring the Linear issue tracker; "is
//      stripe safe" does not bring Stripe.
//   3. A rest made only of filler ("use stripe", "notion mcp server") is the
//      name alone: it counts.
// The search service puts at most a few such servers on page 1 (exact names
// before names that only start with the words); the agent still picks by the
// address it sees. Nothing here knows any brand.
// ---------------------------------------------------------------------------

/** Words that say nothing about the task: articles, pronouns, "use", "mcp", "server". */
const FILLER = new Set([
  "a", "an", "the", "of", "in", "on", "at", "to", "for", "from", "by", "with", "via", "into", "about", "and", "or",
  "is", "are", "was", "be", "it", "its", "this", "that", "these", "those", "my", "me", "i", "we", "our", "you", "your",
  "what", "which", "who", "how", "when", "where", "why", "can", "could", "do", "does", "did", "please", "need", "want",
  "all", "any", "some", "using", "use", "through", "connect", "connector", "integration", "mcp", "server", "servers",
  "tool", "tools", "api", "apis", "app", "official", "remote", "hosted", "account", "now", "today", "new",
  "der", "die", "das", "und", "mit", "für", "von", "im", "zu", "ein", "eine", "mein", "meine",
]);

/** Verbs that every kind of server has ("create", "list"): they cannot tell servers apart. */
const GENERIC_VERBS = new Set([
  "send", "create", "generate", "get", "fetch", "list", "search", "update", "delete", "post", "call", "run",
  "add", "remove", "start", "stop", "write", "read", "set", "make", "build", "find", "query", "lookup", "retrieve",
  "check", "sync", "upload", "download", "copy", "move", "open", "close", "show", "view", "manage", "edit", "change",
]);

/** Registry namespace labels that are not a name ("io.github.acme" → "acme"). */
const GENERIC_LABELS = new Set(["io", "github", "gitlab", "com", "net", "org", "ai", "app", "dev", "co", "www", "mcp", "api", "server"]);

/** Longest name, in words, that can stand inside a question. */
export const MAX_NAME_WORDS = 3;
/** Questions longer than this are sentences, not "name + task": no name pass. */
export const MAX_QUESTION_WORDS = 10;

/** Lowercase words: letters and digits; everything else separates. */
export function words(text: string | undefined | null): string[] {
  if (!text) return [];
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** "tasks" → "task", "invoices" → "invoice": enough to match a word with its plural. */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function wordsOfToolName(name: string): string[] {
  // create_invoice, createInvoice, create-invoice
  return words(name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " "));
}

export interface NameSpan {
  /** The words of the question that may be a name, joined by one space. */
  span: string;
  /** The question's other words that say something about the task (no filler, no generic verbs). */
  rest: string[];
}

/**
 * The parts of a question that could be a server's name: every run of 1 to
 * MAX_NAME_WORDS words that is not the whole question (the search service's
 * own name pass covers that), not filler, not a generic verb and not a number.
 * Longer runs first.
 */
export function nameSpans(query: string): NameSpan[] {
  const w = words(query);
  if (w.length < 2 || w.length > MAX_QUESTION_WORDS) return [];
  const out: NameSpan[] = [];
  const seen = new Set<string>();
  for (let size = Math.min(MAX_NAME_WORDS, w.length - 1); size >= 1; size--) {
    for (let start = 0; start + size <= w.length; start++) {
      const part = w.slice(start, start + size);
      // A name starts and ends with a real word: "of time", "the notion" are not names.
      const edge = (x: string) => FILLER.has(x) || GENERIC_VERBS.has(x) || /^\d+$/.test(x) || x.length < 2;
      if (edge(part[0]) || edge(part[part.length - 1])) continue;
      const span = part.join(" ");
      if (seen.has(span)) continue;
      seen.add(span);
      const rest = [...w.slice(0, start), ...w.slice(start + size)].filter((x) => !FILLER.has(x) && !GENERIC_VERBS.has(x) && x.length >= 2 && !/^\d+$/.test(x));
      out.push({ span, rest });
    }
  }
  return out;
}

/** The namespace's own label: the last one that is not a registry or host label ("io.github.acme" → "acme"). */
function ownLabel(namespace: string): string {
  return namespace.toLowerCase().split(".").filter((l) => !GENERIC_LABELS.has(l)).pop() ?? "";
}

/** A bare registry name: "com.webflow/mcp" (namespace, then the server part). */
const REGISTRY_NAME = /^([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+)\/([^\s/]+)$/i;

/**
 * The names a server goes by: its display name, and when the display name is
 * a bare registry name ("com.webflow/mcp", a registry entry without a title),
 * the namespace's own label ("webflow") and the server part ("vercel mcp" of
 * "com.vercel/vercel-mcp").
 */
export function nameAliases(displayName: string | undefined | null): string[] {
  const shown = (displayName ?? "").trim();
  if (!shown) return [];
  const out = new Set<string>();
  const registry = shown.match(REGISTRY_NAME);
  if (registry) {
    // The registry name itself ("com webflow mcp"), and the namespace's own label. Not the server
    // part alone: it is often a plain word ("mcp-time", "weather"), not a name.
    out.add(words(shown).join(" "));
    const label = ownLabel(registry[1]);
    if (label) out.add(words(label).join(" "));
    return [...out].filter(Boolean);
  }
  const plain = words(shown);
  if (plain.length) out.add(plain.join(" "));
  // "Canva MCP", "GitHub MCP Server": the trailing kind-of-thing words are not part of the name.
  let end = plain.length;
  while (end > 1 && NAME_SUFFIXES.has(plain[end - 1])) end--;
  if (end < plain.length) out.add(plain.slice(0, end).join(" "));
  return [...out];
}

/** Words at the end of a display name that say what it is, not who: "Canva MCP", "Neon MCP Server". */
// Not "api": "Weather API" is a kind of service, not a name.
const NAME_SUFFIXES = new Set(["mcp", "server", "remote", "official"]);

/**
 * "exact": a name of the server is the span; "prefix": a name starts with the
 * span's words. A bare registry name matches only exactly: "ai" or "app" is
 * not the start of the name "ai.acme/tool" or "app.vercel.site/tool".
 */
export function nameMatch(displayName: string | undefined | null, span: string): "exact" | "prefix" | null {
  if (!span) return null;
  const prefixes = !REGISTRY_NAME.test((displayName ?? "").trim());
  let best: "exact" | "prefix" | null = null;
  for (const alias of nameAliases(displayName)) {
    if (alias === span) return "exact";
    if (prefixes && alias.startsWith(`${span} `)) best = "prefix";
  }
  return best;
}

export interface NamedServerText {
  display_name?: string;
  description?: string;
  tags?: string[];
  capabilities?: { tools?: unknown };
}

/** How many of `rest` the server's own name, description, tags and tool names contain. */
export function restWordsMatched(server: NamedServerText, rest: string[]): number {
  if (rest.length === 0) return 0;
  const tools = Array.isArray(server.capabilities?.tools) ? (server.capabilities!.tools as Array<{ name?: unknown }>) : [];
  const own = new Set<string>();
  for (const x of [
    ...words(server.display_name),
    ...words(server.description),
    ...(Array.isArray(server.tags) ? server.tags.flatMap((t) => words(String(t))) : []),
    ...tools.flatMap((t) => (typeof t?.name === "string" ? wordsOfToolName(t.name) : [])),
  ]) own.add(stem(x));
  return new Set(rest.map(stem).filter((x) => own.has(x))).size;
}

/**
 * The rest fits the server (rule 2): at least half of its words are in the
 * server's own texts. No rest to fit is the name alone (rule 3).
 */
export function restFits(server: NamedServerText, rest: string[]): boolean {
  return restWordsMatched(server, rest) >= Math.ceil(rest.length / 2);
}

/**
 * The server's name holds every word of the span (plurals count). In a bare
 * registry name only the namespace's own label is a name word, not its host
 * or registry labels: "io.github.someone/blobpedia" does not mention
 * "github", "app.vercel.someone/site" does not mention "vercel".
 */
export function nameMentions(server: NamedServerText, span: string): boolean {
  const own = new Set(nameWords(server.display_name).map(stem));
  return span.split(" ").every((w) => own.has(stem(w)));
}

function nameWords(displayName: string | undefined | null): string[] {
  const shown = (displayName ?? "").trim();
  const registry = shown.match(REGISTRY_NAME);
  if (!registry) return nameAliases(shown).flatMap((a) => a.split(" "));
  return [...words(ownLabel(registry[1])), ...words(registry[2])];
}

/**
 * Spans still to look up: those that no result already on page 1 carries as
 * its exact name. A page that already shows a server named "Weather" needs no
 * lookup for "weather"; a description that mentions a name does not count.
 * Names that only contain the word do not count either: on 2026-12-08 the page
 * for "notion search pages" held "Notion_connect" and "Notion URL Shape" but
 * not the server named "Notion", and the first version of this rule (two names
 * that contain the word make it the page's topic) kept Notion out.
 */
export function uncoveredSpans(spans: NameSpan[], page: NamedServerText[]): NameSpan[] {
  return spans.filter((s) => !page.some((h) => nameMatch(h.display_name, s.span) === "exact"));
}

/**
 * At most `max` spans to look up, keeping the short ones (most names are one
 * word): longer spans are dropped first. Returned longest first, as
 * pickNamed expects.
 */
export function limitSpans(spans: NameSpan[], max: number): NameSpan[] {
  if (spans.length <= max) return spans;
  const size = (s: NameSpan) => s.span.split(" ").length;
  const keep = new Set([...spans].sort((a, b) => size(a) - size(b)).slice(0, max));
  return spans.filter((s) => keep.has(s));
}

export interface NameCandidate<T> {
  hit: T;
  /** The words of the question that are its name. */
  span: string;
  /** How many of the question's other words it matched (rule 2). */
  fit: number;
}

/**
 * Pick the servers a question names. `found` holds, per span, the servers a
 * name-only lookup returned for it. A shorter span inside a longer one that
 * names a server is not a name of its own ("face" inside "hugging face").
 * Only a server's whole name counts (nameMatch "exact"). Order: longer names
 * first, better fit first, then the lookup's own order. At most `max`, each
 * server once.
 */
export function pickNamed<T extends NamedServerText & { mcp_name: string }>(
  spans: NameSpan[],
  found: Map<string, T[]>,
  max: number,
): NameCandidate<T>[] {
  const named: Array<NameCandidate<T> & { order: number; size: number }> = [];
  const coveredBy: string[] = [];
  let order = 0;
  for (const { span, rest } of spans) {
    // Spans come longest first: a span inside one that already named a server is part of that name.
    if (coveredBy.some((longer) => ` ${longer} `.includes(` ${span} `))) continue;
    let any = false;
    for (const hit of found.get(span) ?? []) {
      const match = nameMatch(hit.display_name, span);
      // Inside a question only a server's whole name counts: "Weather & Geo Intel" is not named by "weather".
      if (match !== "exact") continue;
      any = true;
      if (!restFits(hit, rest)) continue;
      named.push({ hit, span, fit: restWordsMatched(hit, rest), order: order++, size: span.split(" ").length });
    }
    if (any) coveredBy.push(span);
  }
  named.sort((a, b) => b.size - a.size || b.fit - a.fit || a.order - b.order);
  const out: NameCandidate<T>[] = [];
  const taken = new Set<string>();
  for (const c of named) {
    if (out.length >= max) break;
    if (taken.has(c.hit.mcp_name)) continue;
    taken.add(c.hit.mcp_name);
    out.push({ hit: c.hit, span: c.span, fit: c.fit });
  }
  return out;
}
