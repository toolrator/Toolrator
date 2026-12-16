import { existsSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { config } from "./config.js";

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

const pathEngines = join(config.configDir, "search-engines.json");

export const SearchEngineAuthSchema = z
  .object({
    type: z.enum(["bearer", "basic", "header"]),
    tokenEnv: z.string().optional(),
    headerName: z.string().optional(),
  })
  .strict();

/**
 * Matches toolconnector's `SearchEngineConfigSchema` (packages/toolconnector/src/search-config.ts)
 * so any engine saved in Toolpanel is guaranteed to validate cleanly on connector boot.
 */
export const SearchEngineSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9-]+$/, "ID must be lowercase alphanumeric and dashes only (^[a-z0-9-]+$)")
      .max(64)
      .min(1),
    label: z.string().max(80).min(1),
    transport: z.enum(["http", "mcp-http", "mcp-sse", "mcp-stdio"]),
    endpoint: z.string().min(1),
    args: z.array(z.string()).optional(),
    schemaUrl: z.string().url("schemaUrl must be a full http(s) URL").optional(),
    auth: SearchEngineAuthSchema.optional(),
    notes: z.string().max(500).optional(),
    timeoutMs: z.number().int().positive().max(60_000).default(10_000),
    enabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.transport === "mcp-stdio" && (!data.args || data.args.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "args is required when transport is 'mcp-stdio'",
        path: ["args"],
      });
    }
    if (data.transport !== "mcp-stdio") {
      try {
        const u = new URL(data.endpoint);
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "endpoint must use http:// or https://",
            path: ["endpoint"],
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "endpoint must be a valid http(s) URL",
          path: ["endpoint"],
        });
      }
    }
    if (data.auth?.type === "header" && !data.auth.headerName?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "headerName is required when auth type is 'header'",
        path: ["auth", "headerName"],
      });
    }
  });

export type SearchEngine = z.infer<typeof SearchEngineSchema>;

export function hasCustomEnginesFile(): boolean {
  return existsSync(pathEngines);
}

export function defaultEngine(): SearchEngine {
  return SearchEngineSchema.parse({
    id: `${config.productName}-default`,
    label: "This toolpanel's search",
    transport: "http",
    endpoint: config.publicUrl,
    schemaUrl: `${config.publicUrl}/api/search/schema`,
  });
}

export async function readSearchEngines(): Promise<SearchEngine[]> {
  const raw = await readJson<unknown[]>(pathEngines, []);
  if (!Array.isArray(raw)) return [];
  const out: SearchEngine[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = SearchEngineSchema.safeParse(item);
    if (parsed.success && !seen.has(parsed.data.id)) {
      seen.add(parsed.data.id);
      out.push(parsed.data);
    }
  }
  return out;
}

/**
 * The engines the connector gets from `config/auto`. Until the operator saves
 * a list, that is this panel's own search (toolhub behind /api/search), as the
 * connector's implicit default engine: a fresh panel must search out of the
 * box. A list the operator saved, even an empty one, is served as it is.
 */
export async function enginesForConnector(): Promise<SearchEngine[]> {
  if (hasCustomEnginesFile()) return readSearchEngines();
  return [defaultEngine()];
}

export async function writeSearchEngines(engines: SearchEngine[]): Promise<void> {
  // Enforce uniqueness + validation server-side before persisting.
  const deduped: SearchEngine[] = [];
  const seen = new Set<string>();
  for (const e of engines) {
    const parsed = SearchEngineSchema.safeParse(e);
    if (!parsed.success) {
      throw new Error(`Invalid engine "${e?.id}": ${parsed.error.issues.map((i) => i.message).join(", ")}`);
    }
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    deduped.push(parsed.data);
  }
  await writeJson(pathEngines, deduped);
}

/** Remove search-engines.json so the panel reverts to serving its built-in default engine. */
export async function resetSearchEngines(): Promise<void> {
  try {
    await unlink(pathEngines);
  } catch {
    // already absent
  }
}
