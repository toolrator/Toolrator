// ---------------------------------------------------------------------------
// toolhub — Labeling: the stored shape of a decision
// ---------------------------------------------------------------------------
// A decision model reads one tool (name, description, input schema, server
// context) and picks one option per question. What is stored on the tool is
// the pick and its probability, never text:
//
//   tool.decided = { cost: "paid", cost_p: 97, login: "api_key", login_p: 91, h: "3fa9c01b2d4e" }
//
// - `cost` / `login` are present only when the model picked a real option
//   (not "unknown"); `*_p` is its probability in percent. Whether a pick is
//   confident enough to show is decided at query time (see access.ts), so a
//   threshold change needs no new model calls.
// - `h` fingerprints the content the model read (tool text, schema, the
//   server's description, prompt version; not the server's name, not the
//   model id). Same `h` = same question: the stored answer is reused instead
//   of asking again, across re-indexes, syncs and clones of a server.
//   A tool with only `h` was asked and the model had no answer.
//
// The state lives in the index (server document tools + tool documents), not
// in a database.
// ---------------------------------------------------------------------------

export type DecidedCost = "free" | "partly_paid" | "paid";
export type DecidedLogin = "none" | "oauth" | "api_key";

export interface ToolDecided {
  cost?: DecidedCost;
  /** Probability of `cost` in percent (0-100). */
  cost_p?: number;
  login?: DecidedLogin;
  /** Probability of `login` in percent (0-100). */
  login_p?: number;
  /** Fingerprint of the input the model saw. */
  h: string;
}

const COSTS: readonly string[] = ["free", "partly_paid", "paid"];
const LOGINS: readonly string[] = ["none", "oauth", "api_key"];

function percent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : undefined;
}

/**
 * The only way a stored or received value becomes a ToolDecided: unknown keys,
 * odd values and labels without a probability are dropped.
 */
export function sanitizeDecided(value: unknown): ToolDecided | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.h !== "string" || !/^[0-9a-f]{8,64}$/.test(v.h)) return undefined;
  const out: ToolDecided = { h: v.h };
  const costP = percent(v.cost_p);
  if (typeof v.cost === "string" && COSTS.includes(v.cost) && costP !== undefined) {
    out.cost = v.cost as DecidedCost;
    out.cost_p = costP;
  }
  const loginP = percent(v.login_p);
  if (typeof v.login === "string" && LOGINS.includes(v.login) && loginP !== undefined) {
    out.login = v.login as DecidedLogin;
    out.login_p = loginP;
  }
  return out;
}
