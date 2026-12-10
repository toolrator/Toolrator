// ---------------------------------------------------------------------------
// `toolconnector oauth-app …`: the user's own OAuth app for a server's login
// ---------------------------------------------------------------------------
// Some login servers accept only apps registered with them in advance (GitHub,
// company identity providers): no client id metadata documents, no
// registration. The user registers an app there, then saves its client id here:
//
//   toolconnector oauth-app set <server-url> <client-id> [--secret]
//   toolconnector oauth-app list
//   toolconnector oauth-app remove <server-url | login-server-url>
//
// Saved in a terminal, never through an agent tool: a prompt injection cannot
// swap in another app. Kept per login server (issuer), never used at another
// one (MCP 2026-07-28, client registration). A secret, when the app has one,
// is typed hidden and stored like tokens (oauth-clients.json, 0600).
// `remove` also forgets a registration the connector made there itself, so
// the next login registers anew.
// ---------------------------------------------------------------------------

import { Logger } from "./config.js";
import { readSecret } from "./key-cli.js";
import { acceptsMetadataDocument, discoverAsForTarget, registrationEndpoint } from "./oauth-client.js";
import { OAuthStore, PASTE_BACK_REDIRECT_URI } from "./oauth-store.js";

const USAGE = [
  "Save your own OAuth app for a server whose login accepts only apps registered with it in advance.",
  "",
  "  toolconnector oauth-app set <server-url> <client-id> [--secret]   --secret asks for the app's secret (hidden)",
  "  toolconnector oauth-app list",
  "  toolconnector oauth-app remove <server-url | login-server-url>",
  "",
  `In the app's settings, use the callback URL ${PASTE_BACK_REDIRECT_URI}.`,
  "Example: toolconnector oauth-app set https://api.example.com/mcp Iv1.0123456789abcdef",
].join("\n");

function httpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function runOauthAppCli(
  args: string[],
  configDir: string,
  print: (line: string) => void = (l) => console.error(l),
  readHidden: (prompt: string) => Promise<string> = readSecret,
): Promise<number> {
  const store = new OAuthStore(configDir);
  const logger = new Logger("error");
  const [command, first, second] = args;

  if (command === "list") {
    const clients = await store.allClients();
    if (!clients.length) print("No apps saved and no registrations made.");
    for (const c of clients) {
      const kind = c.source === "user" ? "your app" : "registered by the connector";
      print(`${c.issuer}  ${kind}  client id ${c.client_id}  secret: ${c.client_secret ? "saved" : "none"}  (saved ${String(c.saved_at).slice(0, 10)})${c.server ? `  for ${c.server}` : ""}`);
    }
    return 0;
  }

  if (command === "remove" && first) {
    const known = (await store.allClients()).find((c) => c.issuer === first || c.issuer === first.replace(/\/+$/, ""));
    let issuer = known?.issuer;
    if (!issuer) {
      const url = httpUrl(first);
      const discovered = url ? await discoverAsForTarget(url, logger) : null;
      issuer = discovered?.as.issuer;
    }
    if (!issuer || !(await store.removeClient(issuer))) {
      print(`Nothing saved for ${first}.`);
      return 0;
    }
    print(`Removed what was saved for the login server ${issuer}. The next login there starts fresh.`);
    return 0;
  }

  if (command === "set" && first && second) {
    const url = httpUrl(first);
    if (!url) { print(`"${first}" is not a server URL (https://…).`); return 1; }
    const clientId = second.trim();
    if (!clientId || clientId.startsWith("--") || clientId.length > 2048 || /[\s\u0000-\u001f]/.test(clientId)) {
      print(`"${second}" is not a client id.`);
      return 1;
    }
    const discovered = await discoverAsForTarget(url, logger);
    if (!discovered) { print(`No OAuth login found at ${url}. Nothing saved.`); return 1; }
    const { as } = discovered;
    let secret: string | undefined;
    if (args.includes("--secret")) {
      secret = (await readHidden(`Client secret of the app (input hidden, Enter for none): `)) || undefined;
      if (secret && /[\r\n]/.test(secret)) { print("Nothing saved: the secret must be one line."); return 1; }
    }
    await store.saveClient({
      issuer: as.issuer,
      source: "user",
      client_id: clientId,
      ...(secret ? { client_secret: secret } : {}),
      server: url,
      saved_at: new Date().toISOString(),
    });
    print(`Saved. Logins at ${as.issuer} now run as your app, for every server that signs in there.`);
    print(as.device_authorization_endpoint
      ? `That login server offers the device flow: turn it on in the app's settings, or use the callback URL ${PASTE_BACK_REDIRECT_URI}.`
      : `In the app's settings, the callback URL must be ${PASTE_BACK_REDIRECT_URI}.`);
    if (acceptsMetadataDocument(as) || registrationEndpoint(as)) {
      print("(This login server would also accept the connector without your app; yours is used first.)");
    }
    return 0;
  }

  print(USAGE);
  return command === "help" || command === "--help" || command === undefined ? 0 : 1;
}
