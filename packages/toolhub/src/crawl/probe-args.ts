// ---------------------------------------------------------------------------
// toolhub — Schema-valid dummy argument generator for read-only tool probes
// ---------------------------------------------------------------------------
// Generates minimal JSON-Schema-conformant values ONLY for `required` inputs
// of strictly read-only tools (`readOnlyHint: true`, no write verbs). This
// lets the prober pass standard Zod/Pydantic/JSON-Schema validation so hidden
// auth/payment walls and real live responses can be observed instead of
// bouncing at input validation or triggering unhandled 500s on `{}`.
// ---------------------------------------------------------------------------

const MAX_DEPTH = 4;

function tomorrowIso(now: Date): string {
  const d = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  return d.toISOString();
}

function tomorrowDate(now: Date): string {
  return tomorrowIso(now).slice(0, 10);
}

function pickNonNullBranch(branches: unknown): Record<string, unknown> | null {
  if (!Array.isArray(branches)) return null;
  for (const b of branches) {
    if (!b || typeof b !== "object") continue;
    const rec = b as Record<string, unknown>;
    if (rec.type !== "null") return rec;
  }
  return null;
}

function synthValue(
  rawProp: unknown,
  fieldName: string,
  now: Date,
  depth: number,
): unknown {
  if (depth > MAX_DEPTH || !rawProp || typeof rawProp !== "object") return "test";
  const prop = rawProp as Record<string, unknown>;

  if (prop.const !== undefined) return prop.const;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];
  if (prop.default !== undefined && prop.default !== null) return prop.default;
  if (Array.isArray(prop.examples) && prop.examples.length > 0 && prop.examples[0] !== null) {
    return prop.examples[0];
  }

  const branch = pickNonNullBranch(prop.anyOf) ?? pickNonNullBranch(prop.oneOf);
  if (branch && prop.type === undefined) {
    return synthValue(branch, fieldName, now, depth + 1);
  }

  let type = prop.type;
  if (Array.isArray(type)) {
    type = type.find((t) => t !== "null") ?? "string";
  }

  const lower = fieldName.toLowerCase();

  if (type === "integer" || type === "number") {
    let v = typeof prop.minimum === "number" ? Math.max(prop.minimum, 1) : 1;
    if (typeof prop.exclusiveMinimum === "number") {
      v = Math.max(v, prop.exclusiveMinimum + (type === "integer" ? 1 : 0.1));
    }
    if (typeof prop.maximum === "number" && v > prop.maximum) v = prop.maximum;
    if (typeof prop.exclusiveMaximum === "number" && v >= prop.exclusiveMaximum) {
      v = prop.exclusiveMaximum - (type === "integer" ? 1 : 0.1);
    }
    if (/lat(itude)?$/.test(lower) && (typeof prop.minimum !== "number" || 52.52 >= prop.minimum) && (typeof prop.maximum !== "number" || 52.52 <= prop.maximum)) {
      v = 52.52;
    } else if (/(lon|lng|longitude)$/.test(lower) && (typeof prop.minimum !== "number" || 13.4 >= prop.minimum) && (typeof prop.maximum !== "number" || 13.4 <= prop.maximum)) {
      v = 13.4;
    }
    return type === "integer" ? Math.round(v) : v;
  }

  if (type === "boolean") return false;

  if (type === "array") {
    const minItems = typeof prop.minItems === "number" && prop.minItems > 0 ? Math.min(prop.minItems, 2) : 1;
    const itemSchema = prop.items && typeof prop.items === "object" ? prop.items : { type: "string" };
    const out: unknown[] = [];
    for (let i = 0; i < minItems; i++) {
      out.push(synthValue(itemSchema, fieldName, now, depth + 1));
    }
    return out;
  }

  if (type === "object" || (type === undefined && prop.properties && typeof prop.properties === "object")) {
    const obj: Record<string, unknown> = {};
    const props = (prop.properties && typeof prop.properties === "object"
      ? prop.properties
      : {}) as Record<string, unknown>;
    const req = Array.isArray(prop.required) ? prop.required : [];
    for (const k of req) {
      if (typeof k === "string" && k.length > 0) {
        obj[k] = synthValue(props[k], k, now, depth + 1);
      }
    }
    return obj;
  }

  // String (or unspecified schema type)
  const fmt = typeof prop.format === "string" ? prop.format.toLowerCase() : "";
  let s = "test";
  if (fmt === "email" || /email/.test(lower)) {
    s = "example@example.com";
  } else if (fmt === "uri" || fmt === "url" || /(^|_)(url|uri|link|href|endpoint)$/.test(lower)) {
    s = "https://example.com";
  } else if (fmt === "uuid" || /uuid/.test(lower)) {
    s = "00000000-0000-4000-8000-000000000000";
  } else if (fmt === "date-time" || /timestamp|datetime/.test(lower)) {
    s = tomorrowIso(now);
  } else if (fmt === "date" || /(^|_)(date|day|from|to|start_date|end_date)($|_)/.test(lower)) {
    s = tomorrowDate(now);
  } else if (fmt === "ipv4" || fmt === "ipv6" || /(^|_)(ip|ips|ip_address|ip_a|ip_b|ipv4|ipv6)($|_)/.test(lower)) {
    s = "93.184.216.34";
  } else if (fmt === "hostname" || /domain|host/.test(lower)) {
    s = "example.com";
  } else if (/json/.test(lower)) {
    s = "{}";
  } else if (/country/.test(lower)) {
    s = "US";
  } else if (/lang|locale/.test(lower)) {
    s = "en";
  } else if (/currency/.test(lower)) {
    s = "USD";
  } else if (/ticker|symbol/.test(lower)) {
    s = "AAPL";
  } else if (/city|location/.test(lower)) {
    s = "Berlin";
  } else if (/(^|_)id$/.test(lower)) {
    s = "1";
  } else if (/query|search|keyword|term|^q$/.test(lower)) {
    s = "weather";
  }

  const minLength = typeof prop.minLength === "number" && prop.minLength > 0 ? prop.minLength : 0;
  const maxLength = typeof prop.maxLength === "number" && prop.maxLength > 0 ? prop.maxLength : 0;
  if (minLength > s.length) {
    s = s.padEnd(Math.min(minLength, 64), "a");
  }
  if (maxLength > 0 && s.length > maxLength) {
    s = s.slice(0, maxLength);
  }
  return s;
}

/**
 * Build a minimal argument object satisfying every `required` property of an
 * MCP tool's JSON Schema `inputSchema`. Returns `{}` when the tool has no
 * required properties.
 */
export function synthesizeProbeArgs(
  inputSchema: unknown,
  now: Date = new Date(),
): Record<string, unknown> {
  if (!inputSchema || typeof inputSchema !== "object") return {};
  const schema = inputSchema as { properties?: unknown; required?: unknown };
  const req = Array.isArray(schema.required) ? schema.required : [];
  if (req.length === 0) return {};
  const props = (schema.properties && typeof schema.properties === "object"
    ? schema.properties
    : {}) as Record<string, unknown>;
  const args: Record<string, unknown> = {};
  for (const key of req) {
    if (typeof key === "string" && key.length > 0 && key.length <= 128) {
      args[key] = synthValue(props[key], key, now, 0);
    }
  }
  return args;
}
