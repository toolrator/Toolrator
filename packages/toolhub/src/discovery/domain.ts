// ---------------------------------------------------------------------------
// toolhub — Public domain normalization for .well-known discovery (pure)
// ---------------------------------------------------------------------------

const RESERVED_TLDS = new Set([
  "local",
  "localhost",
  "internal",
  "lan",
  "home",
  "corp",
  "intranet",
  "test",
  "invalid",
  "example",
  "onion",
  "arpa",
]);

/** Returns canonical lowercase ASCII hostname, or null if not a public domain. */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw || raw.length > 300) return null;

  let host: string;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    const url = new URL(hasScheme ? raw : `https://${raw}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    host = url.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }

  if (!host || host.length > 253) return null;
  if (host.includes(":") || host.includes("[") || /^\d+(\.\d+){3}$/.test(host)) return null;

  const labels = host.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (!/^[a-z0-9-]+$/.test(label) || label.startsWith("-") || label.endsWith("-")) return null;
  }
  if (RESERVED_TLDS.has(labels[labels.length - 1])) return null;
  return host;
}
