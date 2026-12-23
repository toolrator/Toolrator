// ---------------------------------------------------------------------------
// Consequential calls: the user's allow before a call acts in their name
// ---------------------------------------------------------------------------
// One tool (`mcp_server`) reaches every server, so an "always allow" in the
// app allows everything everywhere. A call needs the user's allow when it acts
// as the user: a key the user saved for the host, the user's stored login, or a
// credential header the agent sends itself; and the tool is not known to be
// read-only. The damage of such a call lands on the user (mail sent, repository
// deleted, order placed in their name).
//
// The switch (TOOLRATOR_CONFIRM_WRITES):
//   unset (default) "as_user": the calls that act as the user are asked.
//   on | all:  every call of a tool not marked read-only is asked.
//   off:       none of them is asked.
// The machine setting wins; otherwise the user's account rule decides
// (call-rules.ts), otherwise the default.
//
// Who asks: the app's own question box. Model-supplied flags are never accepted
// as user confirmation, and when no box can be shown (or the app declines it
// automatically), the call is refused with `not_confirmed` so prompt-injected
// models cannot approve calls on the user's behalf. Users who want such calls
// to run unasked can configure it in their account rules or set
// TOOLRATOR_CONFIRM_WRITES=off in the connector's config.
// ---------------------------------------------------------------------------

export type ConfirmMode = "as_user" | "all" | "off";

export function parseConfirmMode(raw: string | undefined): ConfirmMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (["on", "true", "1", "yes", "all"].includes(v)) return "all";
  if (["off", "false", "0", "no", "none"].includes(v)) return "off";
  return "as_user";
}

/** How a call would act as the user, if it does. Never the value. */
export type Credential = "saved_key" | "login" | "agent_header";

/** Header names that carry who the caller is, not what the call asks for. */
const AUTH_HEADER = /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key|apikey)$|token|secret|api[-_]?key/i;

export function authHeaderIn(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  return Object.keys(headers).find((h) => AUTH_HEADER.test(h) && String(headers[h] ?? "").trim() !== "");
}

/** Methods that only read, or continue a task an allowed call started. */
const NOT_ACTING = new Set(["tools/list", "resources/list", "resources/read", "resources/templates/list", "prompts/list", "prompts/get", "tasks/get", "tasks/update", "tasks/cancel"]);

export interface CallFacts {
  method: string;
  /** true only when the tool is known read-only (search result or the server's own tools/list). */
  readOnly: boolean;
  credential?: Credential;
}

export type Consequence =
  | { kind: "as_user"; credential: Credential }
  | { kind: "write" };

/** Why this call needs the user's allow, or undefined when it does not. */
export function consequenceOf(mode: ConfirmMode, facts: CallFacts): Consequence | undefined {
  if (mode === "off") return undefined;
  if (NOT_ACTING.has(facts.method)) return undefined;
  if (facts.readOnly) return undefined;
  if (facts.credential) return { kind: "as_user", credential: facts.credential };
  if (mode === "all" && facts.method === "tools/call") return { kind: "write" };
  return undefined;
}

const AS_WHOM: Record<Credential, string> = {
  saved_key: "with the key you saved for it",
  login: "with your login",
  agent_header: "with a credential the agent sends in a header",
};

/** The question the user sees in the app. Names only the tool and the host. */
export function confirmQuestion(c: Consequence, tool: string, host: string): string {
  if (c.kind === "as_user") return `Allow the agent to run "${tool}" on ${host} as you (${AS_WHOM[c.credential]})? It is not marked read-only, so it may send, change, buy or delete something.`;
  return `Allow the agent to run "${tool}" on ${host}? It is not marked read-only, so it may send, change, buy or delete something.`;
}

/**
 * What an app that cannot show the question gets instead. `changeAt` is the
 * page of the user's account rules, when the connector is signed in.
 */
export function cannotAskReason(
  c: Consequence,
  mode: ConfirmMode,
  changeAt?: string,
): { reason: string; required_step: string } {
  const what = c.kind === "as_user" ? `This call acts as the user (${AS_WHOM[c.credential].replace(/^with /, "")}) and the tool is not marked read-only`
    : "The user asked to confirm calls that may change something";
  const where = changeAt ? `in their account's connector rules (${changeAt})` : "in their Toolrator account's connector rules (once the connector is signed in with manage_auth start_oauth)";
  const required_step = mode === "all"
    ? "Tell the user; calls like this need an app that can show questions, or TOOLRATOR_CONFIRM_WRITES turned off."
    : `Tell the user; calls like this require an app that can show a confirmation dialog. Nothing was sent. If the user wants such calls to run unasked, they can change it ${where} or set TOOLRATOR_CONFIRM_WRITES=off in the connector's config.`;
  return { reason: `${what}; this app cannot show the question, so nothing was sent`, required_step };
}
