// ---------------------------------------------------------------------------
// Keys saved per host by the user
// ---------------------------------------------------------------------------
// A server that wants an API key gets it from here, not from the conversation:
//   - The user saves it once, in a terminal (`toolconnector key set <host>`).
//     The agent never sees the value, so a prompt injection cannot read it out.
//   - It is sent only to that exact host (and port). A redirect to another
//     host is refused while a saved key is attached (see mcp-client.ts).
//   - <configDir>/host-keys.json, mode 0600. Values are never logged or shown.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";

const FILE = "host-keys.json";

export interface HostKey {
  header: string;
  value: string;
  saved_at: string;
}

/** Host (with a non-default port) of a URL or a bare host name; null when it is neither. */
export function keyHost(urlOrHost: string): string | null {
  const raw = urlOrHost.trim();
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname || u.username || u.password) return null;
    return u.host.toLowerCase();
  } catch {
    return null;
  }
}

/** A header name a server can read; a value without line breaks. */
export function checkKey(header: string, value: string): string | undefined {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) return `"${header}" is not a header name (letters, digits and "-" only).`;
  if (!value.trim()) return "The key is empty.";
  if (/[\r\n]/.test(value)) return "The key must be one line.";
  if (value.length > 8192) return "The key is too long.";
  return undefined;
}

export function maskKeyValue(value: string): string {
  const v = value.replace(/^bearer\s+/i, "");
  return v.length <= 8 ? "••••" : `${v.slice(0, 4)}…${v.slice(-2)}`;
}

export class HostKeyStore {
  constructor(private readonly configDir: string) {}

  private file(): string {
    return path.join(this.configDir, FILE);
  }

  private read(): Record<string, HostKey> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(), "utf8"));
      const keys = raw?.keys;
      if (!keys || typeof keys !== "object") return {};
      const out: Record<string, HostKey> = {};
      for (const [host, k] of Object.entries(keys as Record<string, Partial<HostKey>>)) {
        if (typeof k?.header === "string" && typeof k?.value === "string" && !checkKey(k.header, k.value)) {
          out[host.toLowerCase()] = { header: k.header, value: k.value, saved_at: String(k.saved_at ?? "") };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private write(keys: Record<string, HostKey>): void {
    fs.mkdirSync(this.configDir, { recursive: true });
    fs.writeFileSync(this.file(), JSON.stringify({ keys }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(this.file(), 0o600); } catch { /* not supported on this file system */ }
  }

  /** The key saved for exactly this URL's host, if any. */
  forUrl(url: string): (HostKey & { host: string }) | undefined {
    const host = keyHost(url);
    if (!host) return undefined;
    const k = this.read()[host];
    return k ? { ...k, host } : undefined;
  }

  set(hostOrUrl: string, header: string, value: string): string {
    const host = keyHost(hostOrUrl);
    if (!host) throw new Error(`"${hostOrUrl}" is not a host name or URL.`);
    const problem = checkKey(header, value);
    if (problem) throw new Error(problem);
    const keys = this.read();
    keys[host] = { header, value, saved_at: new Date().toISOString() };
    this.write(keys);
    return host;
  }

  remove(hostOrUrl: string): boolean {
    const host = keyHost(hostOrUrl);
    const keys = this.read();
    if (!host || !keys[host]) return false;
    delete keys[host];
    this.write(keys);
    return true;
  }

  /** Hosts with a saved key; values masked. */
  list(): Array<{ host: string; header: string; key: string; saved_at: string }> {
    return Object.entries(this.read()).map(([host, k]) => ({ host, header: k.header, key: maskKeyValue(k.value), saved_at: k.saved_at }));
  }
}

/** The command the agent tells the user to run; the key is typed there, never in chat. */
export function saveKeyCommand(host: string): string {
  return `npx -y @toolrator/toolconnector key set ${host}`;
}
