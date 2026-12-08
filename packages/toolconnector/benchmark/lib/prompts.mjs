// The three jobs the model does, each with its own short system prompt.
// The model plays the agent's hands, never the judge: it picks tools, writes
// arguments and copies a value out of an answer. Verdicts are made by code.

export const PICK_SYSTEM = `You are the tool-picking step of an AI agent. A user gave the agent a task. The agent searched a catalog of remote MCP servers and got the numbered results below. You choose which tools to try, best first.

How to choose:
- A tool fits only if its name or description says it can deliver what the task asks for, in one call. Matching words are not enough: a "weather" tool for one region does not fit a city elsewhere, a currency tool that only lists currencies does not fit a conversion.
- If a result shows no tools but its server description clearly fits the task, you may pick it with "tool": null to see its tool list.
- Only tools that read or look things up. Never pick a tool that books, buys, pays, orders, sends, posts, creates, changes or deletes anything.
- Skip a tool whose "before" line says it needs a sign-in, a key or a payment per call: the agent has none. "not stated" or "no sign-in found" is fine to try.
- If nothing fits, pick nothing. An empty list is the right answer when no listed tool can do the task; a weak guess is a wrong answer.

Reply with one JSON object and nothing else:
{"picks": [{"result": <result number>, "tool": "<exact tool name>" | null}]}
At most 3 picks, best first.`;

/**
 * The top-N check asks whether a result fits at all; a sign-in, key or payment
 * is recorded afterwards as a wall by the same guard the normal run uses.
 */
export const PROBE_PICK_SYSTEM = PICK_SYSTEM.replace(
  "- Skip a tool whose \"before\" line says it needs a sign-in, a key or a payment per call: the agent has none. \"not stated\" or \"no sign-in found\" is fine to try.",
  "- Pick a fitting tool even if its \"before\" line says it needs a sign-in, a key or a payment: that is checked afterwards.\n- If the tools shown do not fit but the server description clearly fits the task, pick it with \"tool\": null to see its full tool list.",
);
if (PROBE_PICK_SYSTEM === PICK_SYSTEM) throw new Error("PROBE_PICK_SYSTEM: the sign-in rule of PICK_SYSTEM changed; update the replacement");

export const FILL_SYSTEM = `You are the argument-writing step of an AI agent. You get the user's task and one tool of a remote MCP server with its input parameters. Write the arguments for one call that does the task.

Rules:
- Use the parameter names exactly as given and match their types (numbers as numbers, lists as lists, true/false as booleans).
- Fill every required parameter. Add an optional one only when the task needs it.
- Take the values from the task and write them the way such a tool usually expects them: place names in English, ISO codes where a parameter asks for a code (currency "USD", country "AT"), dates as YYYY-MM-DD, latitude and longitude as numbers when a place must be given as coordinates.
- Today is {today} (UTC).
- Never invent ids, keys, tokens, account names or e-mail addresses. If the tool needs something the task does not give and you cannot know it, do not call it.

Reply with one JSON object and nothing else:
{"arguments": { ... }}
or, if the tool cannot be called for this task:
{"cannot": "<what is missing, in a few words>"}`;

export const EXTRACT_SYSTEM = `You read the raw output of a tool call and copy one value out of it. You do not calculate, convert, round or guess: you only copy what is written in the output.

Reply with one JSON object and nothing else:
{"found": true, "value": "<the value exactly as written>", "quote": "<an exact piece of the output, at most 200 characters, that contains the value and shows what it is, with its unit if one is written>"}
or, when the output does not contain the value:
{"found": false}`;

/** The numbered result list the picking step sees: what the agent saw, in its order. */
export function pickUser(task, entries) {
  const lines = [`Task: ${task}`, "", "Search results:"];
  for (const e of entries) {
    lines.push("", `[${e.n}] ${e.server}${e.description ? ` — ${e.description}` : ""}`);
    if (e.tools.length === 0) lines.push(`    (tools not shown${e.toolCount ? `; ${e.toolCount} tools` : ""})`);
    for (const t of e.tools) {
      lines.push(`    - ${t.name}: ${t.description || "(no description)"}`);
      if (t.before) lines.push(`      before: ${t.before}`);
      if (t.input) lines.push(`      input: ${t.input}`);
    }
  }
  return lines.join("\n");
}

export function fillSystem(today) {
  return FILL_SYSTEM.replace("{today}", today);
}

export function fillUser(task, server, tool, rejected) {
  const lines = [
    `Task: ${task}`,
    "",
    `Server: ${server}`,
    `Tool: ${tool.name}`,
    `Description: ${tool.description || "(none)"}`,
    `Input parameters: ${tool.input || "(none stated)"}`,
  ];
  if (rejected) lines.push("", `Your last arguments were rejected: ${rejected}`, "Write corrected arguments.");
  return lines.join("\n");
}

export function extractUser(field, raw) {
  return `The value wanted: ${field}\n\nTool output:\n${raw}`;
}
