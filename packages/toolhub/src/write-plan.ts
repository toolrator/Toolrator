// ---------------------------------------------------------------------------
// toolhub — What to write for a document that may already be stored
// ---------------------------------------------------------------------------
// Writing a document together with its vector makes MeiliSearch rework its
// vector index, once per write task and nearly regardless of how many
// documents the task carries: measured on 59,000 servers and 463,000 tools
// (2 cores), 40-100 s for 8 documents as for 500, and searches are slow
// meanwhile. The same write without a vector takes 1-5 s.
//
// Nearly all writes change facts only (health, login, popularity, a check
// result), so each document is compared with its stored copy first:
//
//   unchanged - nothing to write
//   patch     - only these fields change; the stored vector stays where it is
//   replace   - new document, new text, or a field to take away: write it all
// ---------------------------------------------------------------------------

export type WritePlan =
  | { kind: "unchanged" }
  | {
      kind: "patch";
      /** The fields to write. */
      fields: Record<string, unknown>;
      /** Only date and hash stamps differ: the document says what it said before. */
      stampsOnly: boolean;
    }
  | { kind: "replace" };

/** Fields that say when a document was sent, not what it says. */
const STAMP_FIELDS: ReadonlySet<string> = new Set(["updated_at", "server_health_last_checked", "content_hash"]);

/** Handled by the backend, never compared: the primary key and the vector. */
const BACKEND_FIELDS: ReadonlySet<string> = new Set(["id", "_vectors"]);

/**
 * How to bring the stored copy of a document up to date.
 *
 * @param next          the document as it should be stored
 * @param stored        the stored fields, undefined when there is no copy (or it could not be read)
 * @param vectorCurrent whether the stored vector, or its absence, is already right
 */
export function planWrite(next: object, stored: Record<string, unknown> | undefined, vectorCurrent: boolean): WritePlan {
  if (!stored || !vectorCurrent) return { kind: "replace" };

  // What the backend would read: no undefined fields, no shared references.
  const wanted = JSON.parse(JSON.stringify({ ...next, _vectors: undefined })) as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  let stampsOnly = true;
  for (const [key, value] of Object.entries(wanted)) {
    if (BACKEND_FIELDS.has(key) || sameValue(value, stored[key])) continue;
    fields[key] = value;
    if (!STAMP_FIELDS.has(key)) stampsOnly = false;
  }
  for (const [key, value] of Object.entries(stored)) {
    // A patch cannot take a field away, and a null in its place is not the
    // same: "auth_status NOT EXISTS" finds servers that were never checked.
    if (!BACKEND_FIELDS.has(key) && value != null && wanted[key] == null) return { kind: "replace" };
  }
  return Object.keys(fields).length === 0 ? { kind: "unchanged" } : { kind: "patch", fields, stampsOnly };
}

/** Same JSON value; key order does not count, and null equals absent. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (!sameValue(x[key], y[key])) return false;
  }
  return true;
}
