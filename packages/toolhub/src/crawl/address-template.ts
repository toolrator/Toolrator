// ---------------------------------------------------------------------------
// toolhub — Template endpoint addresses ({placeholder} handling)
// ---------------------------------------------------------------------------
// Some remote MCP endpoints use template URLs ("https://{tenant}/api/mcp").
// When defaults cover every placeholder, we check the filled URL. Otherwise
// the endpoint is marked "needs_address" and never penalized as unreachable.
// ---------------------------------------------------------------------------

import type { UrlVariable } from "../adapters/types.js";

const PLACEHOLDER = /\{([A-Za-z0-9_.-]{1,64})\}/g;
const MAX_VARIABLES = 12;

/** Placeholder names in an address, in order, each once. */
export function placeholdersIn(url: string): string[] {
  return [...new Set([...url.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.replace(/\s+/g, " ").trim();
  return v ? v.slice(0, max) : undefined;
}

/** Extract placeholder metadata from a registry entry's `variables` map. */
export function urlVariablesFor(url: string, declared: unknown): UrlVariable[] | null {
  const names = placeholdersIn(url).slice(0, MAX_VARIABLES);
  if (names.length === 0) return null;
  const all = record(declared) ?? {};
  return names.map((name) => {
    const d = record(all[name]);
    if (!d) return { name, required: true };
    const description = text(d.description, 300);
    // Never store a secret as a default.
    const fallback = d.isSecret === true ? undefined : text(d.default, 200);
    const choices = Array.isArray(d.choices)
      ? d.choices
          .map((c) => text(c, 100))
          .filter((c): c is string => !!c)
          .slice(0, 20)
      : [];
    return {
      name,
      ...(description ? { description } : {}),
      required: d.isRequired === true,
      ...(fallback !== undefined ? { default: fallback } : {}),
      ...(choices.length ? { choices } : {}),
    };
  });
}

/**
 * Returns a checkable concrete URL when no placeholders exist or defaults
 * fill them all; returns null when the endpoint requires a user-supplied value.
 */
export function checkableAddress(
  url: string,
  variables: UrlVariable[] | null | undefined,
): string | null {
  if (placeholdersIn(url).length === 0) return url;
  const byName = new Map((Array.isArray(variables) ? variables : []).map((v) => [v.name, v]));
  const queryStart = url.indexOf("?");
  let complete = true;
  const filled = url.replace(PLACEHOLDER, (whole: string, name: string, offset: number) => {
    const v = byName.get(name);
    if (v?.default !== undefined) return encodeURIComponent(v.default);
    if (v && !v.required && queryStart >= 0 && offset > queryStart) return "";
    complete = false;
    return whole;
  });
  if (!complete) return null;
  try {
    const parsed = new URL(filled);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? filled : null;
  } catch {
    return null;
  }
}
