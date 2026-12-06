// ---------------------------------------------------------------------------
// `where`: a small, safe filter language the agent writes into a search call
// ---------------------------------------------------------------------------
// MongoDB-style JSON conditions, evaluated locally on the search result —
// never executed as code. Models write this shape reliably, and a JSON object
// cannot run anything on the user's machine (search results can carry text
// written by strangers, so no eval / vm here, ever).
//
//   { "tool.cost": { "$in": ["free", "partly_paid"] },
//     "server.health": "healthy",
//     "tool.name": { "$regex": "forecast" },
//     "$or": [ { "tool.login": "none" }, { "server.auth": "open" } ] }
//
// Keys are paths into { server, tool }. A server is kept when the condition
// holds for at least one of its tools (or for the server itself when the
// condition never mentions `tool.`); only the tools that satisfy it are shown.
// ---------------------------------------------------------------------------

export type WhereCondition = Record<string, unknown>;

export class WhereError extends Error {}

const COMPARISON = new Set(["$eq", "$ne", "$in", "$nin", "$gt", "$gte", "$lt", "$lte", "$contains", "$regex", "$options", "$exists", "$not", "$size"]);

/**
 * $regex is always case-insensitive. Agents write MongoDB habits anyway:
 * a leading "(?i)" (invalid in JavaScript) is dropped, and "$options" with
 * i/m/s/x flags is accepted and ignored.
 */
function regexSource(arg: string): string {
  return arg.replace(/^\(\?[imsx]+\)/, "");
}
const LOGICAL = new Set(["$and", "$or", "$nor"]);
const MAX_DEPTH = 8;
const MAX_NODES = 100;
const MAX_REGEX = 200;

export const COST_VALUES = ["free", "partly_paid", "paid", "unknown"] as const;
export const LOGIN_VALUES = ["none", "oauth", "api_key", "required", "unknown"] as const;
export const AUTH_VALUES = ["open", "partial", "required", "unknown"] as const;

const FIXED_VALUES: Record<string, readonly string[]> = {
  "server.auth": AUTH_VALUES, "server.cost": COST_VALUES, "tool.cost": COST_VALUES, "tool.login": LOGIN_VALUES,
};

/** A misspelled value matches nothing, just like a misspelled field. */
function checkFixedValues(key: string, cond: unknown): void {
  const allowed = FIXED_VALUES[key];
  if (!allowed) return;
  const one = (v: unknown) => {
    if (typeof v !== "string" || !allowed.includes(v.toLowerCase())) {
      throw new WhereError(`${key} can only be ${allowed.join(", ")}, you wrote ${JSON.stringify(v)}${Array.isArray(v) ? " (for several values use $in)" : ""}`);
    }
  };
  if (!cond || typeof cond !== "object" || Array.isArray(cond)) return one(cond);
  for (const [op, arg] of Object.entries(cond)) {
    if (op === "$eq" || op === "$ne" || op === "$contains") one(arg);
    else if ((op === "$in" || op === "$nin") && Array.isArray(arg)) arg.forEach(one);
    else if (op === "$not") checkFixedValues(key, arg);
  }
}

/** Fields agents can filter on, for error messages and the tool description. */
export const WHERE_FIELDS = {
  server: ["id", "name", "description", "target", "auth", "health", "cost", "tags", "tool_count"],
  tool: ["name", "description", "cost", "login", "input", "read_only"],
} as const;

/** Throws WhereError with an actionable message when the condition is malformed. */
export function validateWhere(where: unknown): WhereCondition {
  if (!where || typeof where !== "object" || Array.isArray(where)) {
    throw new WhereError("where must be a JSON object, e.g. { \"tool.cost\": { \"$in\": [\"free\"] } }");
  }
  let nodes = 0;
  const mistakes = new Set<string>();
  const collect = (check: () => void) => {
    try {
      check();
    } catch (err) {
      if (!(err instanceof WhereError)) throw err;
      mistakes.add(err.message);
    }
  };
  const walk = (node: unknown, depth: number, path: string): void => {
    if (++nodes > MAX_NODES) throw new WhereError(`where is too large (more than ${MAX_NODES} conditions)`);
    if (depth > MAX_DEPTH) throw new WhereError(`where is nested too deeply (max ${MAX_DEPTH})`);
    if (!node || typeof node !== "object" || Array.isArray(node)) throw new WhereError(`${path || "where"} must be an object`);
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) collect(() => {
      if (LOGICAL.has(key)) {
        if (!Array.isArray(value) || value.length === 0) throw new WhereError(`${key} takes a non-empty array of conditions`);
        value.forEach((v, i) => collect(() => walk(v, depth + 1, `${key}[${i}]`)));
        return;
      }
      if (key.startsWith("$")) throw new WhereError(`unknown operator ${key} at the top of a condition; use one of ${[...LOGICAL].join(", ")}, or a field such as "tool.cost"`);
      const dot = key.indexOf(".");
      const scope = key.slice(0, dot);
      const field = key.slice(dot + 1);
      // A misspelled field would match nothing and read as "no such server exists".
      if (dot < 0 || (scope !== "server" && scope !== "tool") || !(WHERE_FIELDS[scope] as readonly string[]).includes(field)) {
        throw new WhereError(`unknown field "${key}": use server.<${WHERE_FIELDS.server.join("|")}> or tool.<${WHERE_FIELDS.tool.join("|")}>`);
      }
      checkOperand(value, key, depth);
      checkFixedValues(key, value);
    });
  };
  const checkOperand = (value: unknown, key: string, depth: number): void => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return; // implicit $eq
    const ops = Object.entries(value as Record<string, unknown>);
    if (ops.length === 0) throw new WhereError(`${key}: empty operator object`);
    for (const [op, arg] of ops) {
      if (!COMPARISON.has(op)) throw new WhereError(`${key}: unknown operator ${op}; use ${[...COMPARISON].join(", ")}`);
      if ((op === "$in" || op === "$nin") && !Array.isArray(arg)) throw new WhereError(`${key}: ${op} takes an array`);
      if (op === "$regex") {
        if (typeof arg !== "string" || arg.length > MAX_REGEX) throw new WhereError(`${key}: $regex takes a string of at most ${MAX_REGEX} characters`);
        // Nested quantifiers ("(a+)+") can take exponential time on hostile text.
        if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(arg)) throw new WhereError(`${key}: $regex with nested quantifiers is not allowed`);
        try { new RegExp(regexSource(arg), "i"); } catch (e) { throw new WhereError(`${key}: invalid $regex (always case-insensitive; no inline flags): ${(e as Error).message}`); }
      }
      if (op === "$options" && (typeof arg !== "string" || !/^[imsx]*$/.test(arg))) throw new WhereError(`${key}: $options takes i/m/s/x flags ($regex is case-insensitive anyway)`);
      if (op === "$not") checkOperand(arg, key, depth + 1);
    }
  };
  collect(() => walk(where, 0, ""));
  if (mistakes.size > 0) throw new WhereError([...mistakes].join("; "));
  return where as WhereCondition;
}

/** The `server.` fields a condition depends on, without the prefix. */
export function serverFieldsUsed(where: WhereCondition): string[] {
  return Object.keys(flattenKeys(where)).filter((k) => k.startsWith("server.")).map((k) => k.slice("server.".length));
}

/** Whether the condition mentions any `tool.` field (then it is evaluated per tool). */
export function mentionsTool(where: WhereCondition): boolean {
  return Object.keys(flattenKeys(where)).some((k) => k.startsWith("tool."));
}

function flattenKeys(node: unknown, out: Record<string, true> = {}): Record<string, true> {
  if (!node || typeof node !== "object") return out;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (LOGICAL.has(k) && Array.isArray(v)) v.forEach((c) => flattenKeys(c, out));
    else out[k] = true;
  }
  return out;
}

export interface WhereContext {
  server: Record<string, unknown>;
  tool?: Record<string, unknown>;
}

/** Evaluate a validated condition against one server (and optionally one of its tools). */
export function matchWhere(where: WhereCondition, ctx: WhereContext): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === "$and") { if (!(value as WhereCondition[]).every((c) => matchWhere(c, ctx))) return false; continue; }
    if (key === "$or") { if (!(value as WhereCondition[]).some((c) => matchWhere(c, ctx))) return false; continue; }
    if (key === "$nor") { if ((value as WhereCondition[]).some((c) => matchWhere(c, ctx))) return false; continue; }
    const [scope, field] = key.split(".", 2);
    const subject = scope === "tool" ? ctx.tool : ctx.server;
    const actual = subject ? subject[field] : undefined;
    if (!matchValue(actual, value)) return false;
  }
  return true;
}

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v);

function equals(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(actual)) return actual.some((a) => equals(a, expected));
  return lower(actual) === lower(expected);
}

function compare(actual: unknown, expected: unknown): number | null {
  if (typeof actual === "number" && typeof expected === "number") return actual - expected;
  if (typeof actual === "string" && typeof expected === "string") return actual.localeCompare(expected);
  return null;
}

function matchValue(actual: unknown, cond: unknown): boolean {
  if (!cond || typeof cond !== "object" || Array.isArray(cond)) return equals(actual, cond);
  for (const [op, arg] of Object.entries(cond as Record<string, unknown>)) {
    let ok: boolean;
    switch (op) {
      case "$eq": ok = equals(actual, arg); break;
      case "$ne": ok = !equals(actual, arg); break;
      case "$in": ok = (arg as unknown[]).some((a) => equals(actual, a)); break;
      case "$nin": ok = !(arg as unknown[]).some((a) => equals(actual, a)); break;
      case "$gt": { const c = compare(actual, arg); ok = c !== null && c > 0; break; }
      case "$gte": { const c = compare(actual, arg); ok = c !== null && c >= 0; break; }
      case "$lt": { const c = compare(actual, arg); ok = c !== null && c < 0; break; }
      case "$lte": { const c = compare(actual, arg); ok = c !== null && c <= 0; break; }
      case "$contains":
        ok = Array.isArray(actual) ? actual.some((a) => equals(a, arg))
          : typeof actual === "string" && typeof arg === "string" && actual.toLowerCase().includes(arg.toLowerCase());
        break;
      case "$regex":
        // Bounded input: descriptions are clipped before they get here.
        ok = typeof actual === "string" && new RegExp(regexSource(arg as string), "i").test(actual.slice(0, 4000));
        break;
      case "$options": ok = true; break;
      case "$exists": ok = (actual !== undefined && actual !== null) === Boolean(arg); break;
      case "$size": ok = Array.isArray(actual) && actual.length === arg; break;
      case "$not": ok = !matchValue(actual, arg); break;
      default: ok = false;
    }
    if (!ok) return false;
  }
  return true;
}
