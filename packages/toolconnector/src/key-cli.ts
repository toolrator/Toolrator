// ---------------------------------------------------------------------------
// `toolconnector key …`: the user saves a key for one host, in a terminal
// ---------------------------------------------------------------------------
//   toolconnector key set <host> [header]   asks for the key (hidden), saves it
//   toolconnector key list                  hosts with a saved key (masked)
//   toolconnector key remove <host>
// The key is typed here, never in a chat, so the agent never sees it.
// ---------------------------------------------------------------------------

import readline from "node:readline";
import { HostKeyStore, keyHost } from "./host-keys.js";

const USAGE = [
  "Save a key for one MCP server host. The connector sends it to that host only.",
  "",
  "  toolconnector key set <host> [header]   header defaults to Authorization (sent as 'Bearer <key>')",
  "  toolconnector key list",
  "  toolconnector key remove <host>",
  "",
  "Example: toolconnector key set api.example.com x-api-key",
].join("\n");

/** Read one line without echoing it (a TTY), or all of stdin (piped). */
export async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let data = "";
    for await (const chunk of process.stdin) data += chunk;
    return data.trim();
  }
  const out = process.stderr;
  out.write(prompt);
  const rl = readline.createInterface({ input: process.stdin, terminal: true });
  // Hide what is typed: the key must not stay on screen or in a recording.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
  return new Promise((resolve) => {
    rl.question("", (answer) => {
      rl.close();
      out.write("\n");
      resolve(answer.trim());
    });
  });
}

export async function runKeyCli(args: string[], configDir: string, print: (line: string) => void = (l) => console.error(l)): Promise<number> {
  const store = new HostKeyStore(configDir);
  const [command, hostArg, headerArg] = args;
  if (command === "list") {
    const keys = store.list();
    if (!keys.length) print("No keys saved.");
    for (const k of keys) print(`${k.host}  ${k.header}: ${k.key}  (saved ${k.saved_at.slice(0, 10)})`);
    return 0;
  }
  if (command === "remove" && hostArg) {
    print(store.remove(hostArg) ? `Removed the key for ${keyHost(hostArg)}.` : `No key saved for ${hostArg}.`);
    return 0;
  }
  if (command === "set" && hostArg) {
    const host = keyHost(hostArg);
    if (!host) { print(`"${hostArg}" is not a host name or URL.`); return 1; }
    const header = headerArg ?? "Authorization";
    const raw = await readSecret(`Key for ${host} (input hidden): `);
    if (!raw) { print("Nothing saved: the key was empty."); return 1; }
    const value = header.toLowerCase() === "authorization" && !/\s/.test(raw) ? `Bearer ${raw}` : raw;
    try {
      store.set(host, header, value);
    } catch (err) {
      print(`Nothing saved: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    print(`Saved. Calls to ${host} now carry it in "${header}"; no other host gets it. The agent never sees it.`);
    return 0;
  }
  print(USAGE);
  return command === "help" || command === "--help" || command === undefined ? 0 : 1;
}
