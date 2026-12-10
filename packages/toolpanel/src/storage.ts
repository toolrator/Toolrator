import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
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

export const SearchEngineSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9-]+$/, "id must match ^[a-z0-9-]+$")
      .max(64)
      .min(1),
    label: z.string().max(80).min(1),
    transport: z.enum(["http", "mcp-http", "mcp-sse", "mcp-stdio"]),
    endpoint: z.string().min(1),
    args: z.array(z.string()).optional(),
    schemaUrl: z.string().optional(),
    auth: SearchEngineAuthSchema.optional(),
    notes: z.string().max(500).optional(),
    timeoutMs: z.number().int().positive().max(60_000).default(10_000),
    enabled: z.boolean().default(true),
  })
  .strict();

export type SearchEngine = z.infer<typeof SearchEngineSchema>;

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
  if (existsSync(pathEngines)) return readSearchEngines();
  return [SearchEngineSchema.parse({
    id: `${config.productName}-default`,
    label: "This toolpanel's search",
    transport: "http",
    endpoint: config.publicUrl,
    schemaUrl: `${config.publicUrl}/api/search/schema`,
  })];
}

export async function writeSearchEngines(engines: SearchEngine[]): Promise<void> {
  // Enforce uniqueness + validation server-side before persisting.
  const deduped: SearchEngine[] = [];
  const seen = new Set<string>();
  for (const e of engines) {
    const parsed = SearchEngineSchema.safeParse(e);
    if (!parsed.success) throw new Error(`Invalid engine "${e?.id}": ${parsed.error.issues.map((i) => i.message).join(", ")}`);
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    deduped.push(parsed.data);
  }
  await writeJson(pathEngines, deduped);
}

// The legacy device-codes store (device-codes.json) was removed along with
// the legacy API-key device flow. Toolpanel keeps only the verify-key /
// config-auto contract surface plus its admin UI.
