// ---------------------------------------------------------------------------
// Input check for mcp_server
// ---------------------------------------------------------------------------
// A call that quietly drops part of the request does something else than the
// agent asked: a tool input written outside params.arguments was thrown away and
// the tool still ran. So nothing is guessed, converted or ignored. Every mistake
// is named, with where it belongs, and nothing is sent until all are fixed.
//
// Not checked here: the names of a tool's own inputs (inside params.arguments,
// the server decides) and the params of methods the connector only passes on.
// ---------------------------------------------------------------------------

import { isObject, show, text, whole } from "./search-input.js";

const TOP_FIELDS = ["target", "method", "params", "headers", "max_chars", "match", "user_confirmed", "always_allow"];

/** Methods whose params the connector reads itself: anything else would be dropped. */
const PARAM_FIELDS: Record<string, string[]> = {
  "tools/call": ["name", "arguments", "requestState", "inputResponses"],
  "tools/list": [],
  "resources/list": [],
  "resources/read": ["uri"],
  "prompts/list": [],
  "prompts/get": ["name", "arguments"],
};

const NAME_LOOKALIKES = new Set(["tool", "tool_name", "toolName", "prompt", "prompt_name"]);
const ARGUMENTS_LOOKALIKES = new Set(["arguments", "args", "input", "inputs", "parameters"]);
const TARGET_LOOKALIKES = new Set(["url", "server", "server_url", "endpoint"]);

const filled = (v: unknown) => typeof v === "string" && !!v.trim();

function required(value: unknown, name: string, hint: string): string | undefined {
  if (value === undefined || (typeof value === "string" && !value.trim())) return `"${name}" is missing: ${hint}`;
  return text(value, name);
}

function unknownTopField(name: string, method: unknown): string {
  const takes = typeof method === "string" ? PARAM_FIELDS[method] : undefined;
  if (takes?.includes("arguments") && ARGUMENTS_LOOKALIKES.has(name)) {
    return `"${name}" does not go there: write the inputs in "params.arguments".`;
  }
  if (takes?.includes("name") && (name === "name" || NAME_LOOKALIKES.has(name))) {
    return `"${name}" does not go there: write the name in "params.name".`;
  }
  if (takes?.includes(name) || name === "uri" || name === "requestState" || name === "inputResponses") {
    return `"${name}" goes inside "params": write it as "params.${name}".`;
  }
  const meant = TARGET_LOOKALIKES.has(name) ? "target" : name === "header" ? "headers" : undefined;
  if (meant) return `There is no field "${name}". Write it in "${meant}".`;
  return `There is no field "${name}". Fields you can use there: ${TOP_FIELDS.join(", ")}.`;
}

function unknownParam(name: string, method: string, takes: string[]): string {
  if (!takes.length && (name === "cursor" || name === "limit" || name === "offset")) {
    return `Leave "params.${name}" out: the connector already returns the whole list, there is no next page to ask for.`;
  }
  if (TOP_FIELDS.includes(name)) return `"${name}" goes next to "params", not inside it.`;
  if (takes.includes("name") && NAME_LOOKALIKES.has(name)) {
    return `There is no field "params.${name}". The name goes in "params.name".`;
  }
  if (takes.includes("arguments")) {
    return `There is no field "params.${name}". If it is an input of the ${method === "tools/call" ? "tool" : "prompt"}, put it inside "params.arguments".`;
  }
  return `There is no field "params.${name}". ${method} takes ${takes.length ? takes.map((f) => `params.${f}`).join(", ") : "no params"}.`;
}

/** Every mistake in an mcp_server call; empty when it can be sent. */
export function checkCallInput(input: Record<string, unknown>): string[] {
  const mistakes: string[] = [];
  const add = (mistake: string | undefined) => {
    if (mistake) mistakes.push(mistake);
  };
  const { target, method, params, headers, max_chars, match, user_confirmed, always_allow } = input;
  const given = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);

  const unknownTop = given(input).filter((name) => !TOP_FIELDS.includes(name));
  for (const name of unknownTop) add(unknownTopField(name, method));

  if (!(target === undefined && unknownTop.some((name) => TARGET_LOOKALIKES.has(name)))) {
    add(required(target, "target", "write the server's URL there (the 'target' of a search result)."));
  }
  add(required(method, "method", 'write what to do there, such as "tools/list" or "tools/call".'));

  if (user_confirmed !== undefined && typeof user_confirmed !== "boolean") {
    add(`"user_confirmed" must be true or false, you wrote ${show(user_confirmed)}.`);
  }
  if (always_allow !== undefined && typeof always_allow !== "boolean") {
    add(`"always_allow" must be true or false, you wrote ${show(always_allow)}.`);
  }
  if (max_chars !== undefined) add(whole(200, 500_000)(max_chars, "max_chars"));
  if (match !== undefined) {
    add(text(match, "match"));
    if (typeof match === "string" && match.length > 200) add(`"match" can be at most 200 characters, you wrote ${match.length}.`);
    if (filled(method) && method !== "tools/list") {
      add(`"match" only works with method "tools/list"; leave it out for "${method}".`);
    }
  }

  // Header values can be keys or tokens: they are never repeated in a message.
  if (headers !== undefined) {
    if (!isObject(headers)) add('"headers" must be an object such as { "x-api-key": "…" }.');
    else {
      for (const name of given(headers)) {
        if (typeof headers[name] !== "string") add(`"headers.${name}" must be text.`);
      }
    }
  }

  if (params !== undefined && !isObject(params)) {
    add(`"params" must be an object such as { "name": "…", "arguments": { … } }, you wrote ${show(params)}. Do not send it as text.`);
    return mistakes;
  }

  const takes = typeof method === "string" && Object.hasOwn(PARAM_FIELDS, method) ? PARAM_FIELDS[method] : undefined;
  if (!takes) return mistakes;
  const p = isObject(params) ? params : {};

  const unknown = given(p).filter((name) => !takes.includes(name));
  for (const name of unknown) add(unknownParam(name, method as string, takes));

  // A name written in the wrong place is already explained; do not also call it missing.
  const misplacedName = [...unknown, ...unknownTop].some((name) => name === "name" || NAME_LOOKALIKES.has(name));
  if (takes.includes("name") && !(p.name === undefined && misplacedName)) {
    const list = method === "tools/call" ? "tools/list" : "prompts/list";
    add(required(p.name, "params.name", `write the name there; method "${list}" shows the names.`));
  }
  if (takes.includes("uri") && !(p.uri === undefined && unknownTop.includes("uri"))) {
    add(required(p.uri, "params.uri", 'write the resource\'s URI there; method "resources/list" shows them.'));
  }
  if (p.arguments !== undefined && takes.includes("arguments") && !isObject(p.arguments)) {
    add(`"params.arguments" must be an object of named inputs such as { "city": "Berlin" }, you wrote ${show(p.arguments)}. Do not send it as text.`);
  }
  if (p.requestState !== undefined && takes.includes("requestState")) add(text(p.requestState, "params.requestState"));
  if (p.inputResponses !== undefined && takes.includes("inputResponses") && !isObject(p.inputResponses)) {
    add(`"params.inputResponses" must be an object, you wrote ${show(p.inputResponses)}.`);
  }

  return mistakes;
}
