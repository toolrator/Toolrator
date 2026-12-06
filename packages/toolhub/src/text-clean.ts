/**
 * Publisher text goes into the index, into embeddings, into the decision model and,
 * in search results, into an agent's context. Two things in it are invisible to the
 * person reading it in a browser but read by a model:
 *
 *  - invisible characters ("ASCII smuggling": text written in Unicode tag characters,
 *    or hidden between visible letters with zero-width spaces), and bidirectional
 *    controls that make text display in a different order than a model reads it;
 *  - HTML comments.
 *
 * They are removed. Not removed: zero-width (non-)joiners and the left/right marks,
 * which real Persian, Arabic, Hebrew, Indic text and emoji sequences need.
 */

// U+00AD soft hyphen · U+200B zero-width space · U+202A–202E bidi embeddings and
// overrides · U+2060–2064 word joiner and invisible operators · U+2066–2069 bidi
// isolates · U+FEFF byte order mark · U+E0000–E007F tag characters · U+E0100–E01EF
// variation selectors supplement (another smuggling channel).
const HIDDEN = /[­​‪-‮⁠-⁤⁦-⁩﻿]|\uDB40[\uDC00-\uDC7F\uDD00-\uDDEF]/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** True when the text has something `cleanPublisherText` would remove. */
export function hasHiddenText(text: string): boolean {
  HIDDEN.lastIndex = 0;
  return text.includes("<!--") || HIDDEN.test(text);
}

export function cleanPublisherText(text: string): string {
  if (!text) return text;
  // The overwhelmingly common case: nothing to do, no regex replace, no new string.
  if (!hasHiddenText(text)) return text;
  return text.replace(HTML_COMMENT, "").replace(HIDDEN, "");
}

/**
 * `cleanPublisherText` over every string value of a JSON-like structure (a server's
 * `capabilities`: tool descriptions, parameter descriptions, enum texts). Object keys
 * are left alone, because a property or tool name is what a call has to use.
 * Returns the same object when nothing needed cleaning, so the common case copies
 * nothing and a content fingerprint over the value does not change.
 */
export function cleanPublisherTextDeep<T>(value: T, depth = 0): T {
  if (typeof value === "string") return cleanPublisherText(value) as unknown as T;
  if (depth > 24 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const next = cleanPublisherTextDeep(value[i], depth + 1);
      if (next !== value[i]) {
        out ??= value.slice();
        out[i] = next;
      }
    }
    return (out ?? value) as unknown as T;
  }
  let out: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const next = cleanPublisherTextDeep(child, depth + 1);
    if (next !== child) {
      out ??= { ...(value as Record<string, unknown>) };
      out[key] = next;
    }
  }
  return (out ?? value) as T;
}
