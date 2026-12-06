// ---------------------------------------------------------------------------
// Input check for search_mcp_ecosystem
// ---------------------------------------------------------------------------
// A search that quietly drops part of the request answers a different question
// than the agent asked: unknown names returned unrelated servers, `cost: "free"`
// returned paid tools. So nothing is guessed, converted or ignored. Every mistake
// is named, with how to write it, and nothing is searched until all are fixed.
// ---------------------------------------------------------------------------

import { DEFAULT_ENGINE_ID } from "./config.js";
import { DEFAULT_SCHEMA, FALLBACK_SCHEMA, type EngineSchema } from "./schema-cache.js";
import { validateWhere, AUTH_VALUES, COST_VALUES, LOGIN_VALUES } from "./where.js";

export { AUTH_VALUES, COST_VALUES, LOGIN_VALUES };
export const DETAIL_VALUES = ["names", "compact", "full"] as const;

/** Returns what is wrong with a value, or undefined. */
type Rule = (value: unknown, name: string) => string | undefined;

export function show(value: unknown): string {
  const s = JSON.stringify(value) ?? String(value);
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export const text: Rule = (v, name) => (typeof v === "string" ? undefined : `"${name}" must be text, you wrote ${show(v)}.`);

const flag: Rule = (v, name) =>
  typeof v === "boolean" ? undefined : `"${name}" must be true or false (without quotes), you wrote ${show(v)}.`;

export const whole = (min: number, max?: number): Rule => (v, name) => {
  if (typeof v === "number" && Number.isInteger(v) && v >= min && (max === undefined || v <= max)) return undefined;
  const range = max === undefined ? `of at least ${min}` : `from ${min} to ${max}`;
  const hint = typeof v === "string" && /^\d+$/.test(v) ? ` Write ${v}.` : "";
  return `"${name}" must be a whole number ${range}, you wrote ${show(v)}.${hint}`;
};

const choice = (values: readonly string[]): Rule => (v, name) =>
  values.includes(v as string) ? undefined : `"${name}" cannot be ${show(v)}. Allowed values: ${values.join(", ")}.`;

const listOf = (values: readonly string[]): Rule => (v, name) => {
  const allowed = `Allowed values: ${values.join(", ")}.`;
  if (!Array.isArray(v)) {
    const hint = values.includes(v as string) ? `Write [${show(v)}].` : allowed;
    return `"${name}" must be a list, you wrote ${show(v)}. ${hint}`;
  }
  if (v.length === 0) return `"${name}" is an empty list. Leave "${name}" out if you do not want this filter.`;
  const unknown = v.filter((x) => !values.includes(x as string));
  return unknown.length ? `"${name}" does not know ${unknown.map(show).join(", ")}. ${allowed}` : undefined;
};

const where: Rule = (v) => {
  try {
    validateWhere(v);
    return undefined;
  } catch (err) {
    return `"where": ${err instanceof Error ? err.message : String(err)}`;
  }
};

/** Fields that may stand next to `arguments` or inside it. */
const SEARCH_FIELDS: Record<string, Rule> = {
  query: text,
  limit: whole(1),
  offset: whole(0),
  exclude_paid: flag,
  exclude_unhealthy: flag,
  cost: listOf(COST_VALUES),
  login: listOf(LOGIN_VALUES),
  where,
};

/** Fields that only stand next to `arguments`. */
const TOP_FIELDS = ["engine", "arguments", "tools_per_server", "detail"];

const QUERY_LOOKALIKES = new Set(["q", "search", "search_query", "text", "term", "terms", "keyword", "keywords", "prompt"]);

function unknownField(name: string, known: string[]): string {
  if (name === "has") {
    return 'You cannot filter by "has": it only appears in results. To filter by price use "cost", by sign-in use "login".';
  }
  // Removed in 0.5: one sign-in filter instead of three.
  if (name === "no_login" || name === "auth") {
    return `There is no field "${name}" any more. For tools usable without signing in write "login": ["none"]; "login" also takes oauth, api_key, required, unknown.`;
  }
  if (QUERY_LOOKALIKES.has(name) && known.includes("query")) {
    return `There is no field "${name}". The search words go in "query".`;
  }
  return `There is no field "${name}". Fields you can use there: ${known.join(", ")}.`;
}

export interface CheckedEngine {
  readonly id: string;
  readonly schema: EngineSchema;
}

/**
 * Every mistake in a search request; empty when it can be run.
 *
 * The built-in engine receives only the fields listed here. Another engine is
 * checked against the fields its own schema declares; when it declares none (or
 * accepts additional ones), its fields cannot be known and are passed on.
 */
export function checkSearchInput(input: Record<string, unknown>, engines: readonly CheckedEngine[]): string[] {
  const mistakes: string[] = [];
  const add = (mistake: string | undefined) => {
    if (mistake) mistakes.push(mistake);
  };

  const engine = engines.find((e) => e.id === (input.engine ?? engines[0]?.id));
  const builtIn = !!engine && (engine.id === DEFAULT_ENGINE_ID || engine.id === "toolhub-default");
  const schema = engine?.schema.inputSchema as { properties?: unknown; additionalProperties?: unknown } | undefined;
  const declared = !builtIn && isObject(schema?.properties) ? schema.properties : {};
  const declaresAll = !builtIn && !!engine && engine.schema !== DEFAULT_SCHEMA && engine.schema !== FALLBACK_SCHEMA
    && Object.keys(declared).length > 0 && !schema?.additionalProperties;

  const topRules: Record<string, Rule> = {
    ...SEARCH_FIELDS,
    engine: choice(engines.map((e) => e.id)),
    arguments: (v) => (isObject(v) ? undefined : `"arguments" must be an object such as { "query": "send an email" }, you wrote ${show(v)}.`),
    tools_per_server: whole(0, 20),
    detail: choice(DETAIL_VALUES),
  };
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    add(Object.hasOwn(topRules, name) ? topRules[name](value, name) : unknownField(name, Object.keys(topRules)));
  }

  const args = isObject(input.arguments) ? input.arguments : {};
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined || Object.hasOwn(declared, name)) continue; // the engine's own field
    if (Object.hasOwn(SEARCH_FIELDS, name)) add(SEARCH_FIELDS[name](value, name));
    else if (!builtIn && !declaresAll) continue;
    else if (TOP_FIELDS.includes(name)) add(`"${name}" goes next to "arguments", not inside it.`);
    else add(unknownField(name, [...new Set([...Object.keys(declared), ...Object.keys(SEARCH_FIELDS)])]));
  }

  for (const name of Object.keys(SEARCH_FIELDS)) {
    if (input[name] !== undefined && args[name] !== undefined && JSON.stringify(input[name]) !== JSON.stringify(args[name])) {
      add(`"${name}" is written twice with different values (next to "arguments" and inside it). Keep one.`);
    }
  }

  const query = input.query ?? args.query;
  const lookalike = [...Object.keys(input), ...Object.keys(args)].some((name) => QUERY_LOOKALIKES.has(name));
  if (builtIn && !lookalike && (query === undefined || (typeof query === "string" && !query.trim()))) {
    add('"query" is missing: write the search words in "query".');
  }

  // The same mistake written in both places is said once.
  return [...new Set(mistakes)];
}
