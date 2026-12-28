// ---------------------------------------------------------------------------
// Input check for manage_auth
// ---------------------------------------------------------------------------
// Same rule as the other two tools: nothing is guessed or silently dropped.
// An unknown field, or a field the chosen action does not read, is named as a
// mistake and nothing is done until it is fixed.
// ---------------------------------------------------------------------------

import { isObject } from "./search-input.js";

export const AUTH_ACTIONS = [
  "status",
  "logout",
  "oauth_status",
  "oauth_logout",
  "start_oauth",
  "complete_oauth",
  "data_sharing",
  "confirm_calls",
] as const;

const FIELDS = ["action", "target", "scopes", "redirect_url", "answer"];

/** Which optional fields each action reads. */
const READS: Record<string, string[]> = {
  status: [],
  logout: [],
  oauth_status: [],
  oauth_logout: [],
  start_oauth: ["target", "scopes"],
  complete_oauth: ["redirect_url"],
  data_sharing: ["answer"],
  confirm_calls: ["answer"],
};

const LOOKALIKES: Record<string, string> = {
  url: "target",
  server: "target",
  server_url: "target",
  scope: "scopes",
  redirect: "redirect_url",
  redirect_uri: "redirect_url",
  url_after_login: "redirect_url",
  share: "answer",
  consent: "answer",
  value: "answer",
};

/** Every mistake in a manage_auth call; empty when it can run. */
export function checkAuthInput(input: unknown): string[] {
  if (!isObject(input)) return ["The input must be an object with an \"action\"."];
  const mistakes: string[] = [];
  const given = Object.keys(input).filter((k) => input[k] !== undefined);
  const action = input.action;

  for (const name of given.filter((n) => !FIELDS.includes(n))) {
    const meant = LOOKALIKES[name];
    mistakes.push(meant
      ? `There is no field "${name}". Write it in "${meant}".`
      : `There is no field "${name}". Fields you can use: ${FIELDS.join(", ")}.`);
  }

  if (typeof action !== "string" || !(AUTH_ACTIONS as readonly string[]).includes(action)) {
    mistakes.push(`"action" must be one of: ${AUTH_ACTIONS.join(", ")}.`);
    return mistakes;
  }

  const reads = READS[action];
  for (const name of given.filter((n) => n !== "action" && FIELDS.includes(n) && !reads.includes(n))) {
    const owner = Object.entries(READS).filter(([, f]) => f.includes(name)).map(([a]) => a);
    mistakes.push(`"${action}" does not use "${name}" (only ${owner.join(", ")} does). Leave it out.`);
  }

  if (input.target !== undefined && (typeof input.target !== "string" || !input.target.trim())) {
    mistakes.push("\"target\" must be the server URL as text.");
  }
  if (input.scopes !== undefined && (!Array.isArray(input.scopes) || input.scopes.some((s) => typeof s !== "string" || !s.trim()))) {
    mistakes.push("\"scopes\" must be a list of scope names, e.g. [\"read\"].");
  }
  if (input.redirect_url !== undefined && typeof input.redirect_url !== "string") {
    mistakes.push("\"redirect_url\" must be the full address from the browser, as text.");
  }
  if (action === "complete_oauth" && (typeof input.redirect_url !== "string" || !input.redirect_url.trim())) {
    mistakes.push("\"complete_oauth\" needs \"redirect_url\": the FULL address the browser showed after the user approved.");
  }
  if (input.answer !== undefined) {
    if (action === "data_sharing" && input.answer !== "no") {
      mistakes.push("\"data_sharing\" cannot be turned on by the agent; the user must enable it via the app's popup prompt or TOOLRATOR_TELEMETRY=on in the MCP client config. Pass \"no\" to turn it off, or leave \"answer\" out to check status.");
    } else if (action === "confirm_calls" && input.answer !== "ask") {
      mistakes.push("\"answer\" must be \"ask\" (disabling confirmations requires the app's confirmation dialog, your account's connector rules, or TOOLRATOR_CONFIRM_WRITES=off). Leave it out to only see the current setting.");
    }
  }
  return mistakes;
}
