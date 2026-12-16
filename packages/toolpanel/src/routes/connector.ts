import { Hono } from "hono";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config.js";
import {
  defaultEngine,
  enginesForConnector,
  hasCustomEnginesFile,
  readSearchEngines,
  resetSearchEngines,
  writeSearchEngines,
  SearchEngineSchema,
  type SearchEngine,
} from "../storage.js";
import { testSearchEngine } from "../lib/mcp-probe.js";
import { recordAutoPullOk, recordVerifyKey } from "../whoami.js";

const enginesPath = join(config.configDir, "search-engines.json");

async function enginesMtime(): Promise<Date> {
  try {
    const st = await stat(enginesPath);
    return st.mtime;
  } catch {
    return new Date(0);
  }
}

export const connector = new Hono();

// GET /api/connector/config — read search-engines.json (UI uses this)
connector.get("/api/connector/config", async (c) => {
  const usingDefault = !hasCustomEnginesFile();
  const engines = await readSearchEngines();
  return c.json({
    searchEngines: engines,
    usingDefault,
    defaultEngine: defaultEngine(),
  });
});

// PUT /api/connector/config — write search-engines.json (UI uses this)
// Returns:
//   200 { success: true }                            — saved cleanly
//   400 { error: "invalid_input", invalid: [...] }   — at least one row failed Zod or duplicate validation.
//   400 { error: "invalid_input", message }          — body itself was malformed.
connector.put("/api/connector/config", async (c) => {
  let body: { searchEngines?: SearchEngine[] };
  try {
    body = (await c.req.json()) as { searchEngines?: SearchEngine[] };
  } catch {
    return c.json({ error: "invalid_input", message: "Expected JSON body." }, 400);
  }
  if (!Array.isArray(body?.searchEngines)) {
    return c.json({ error: "invalid_input", message: "`searchEngines` must be an array." }, 400);
  }
  const invalid: Array<{ index: number; id: string | null; field?: string; message: string }> = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < body.searchEngines.length; i++) {
    const e = body.searchEngines[i];
    const parsed = SearchEngineSchema.safeParse(e);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        invalid.push({
          index: i,
          id: typeof e?.id === "string" ? e.id : null,
          field: issue.path.join(".") || undefined,
          message: issue.message,
        });
      }
    } else if (seenIds.has(parsed.data.id)) {
      invalid.push({
        index: i,
        id: parsed.data.id,
        field: "id",
        message: `Duplicate engine ID "${parsed.data.id}". Each engine must have a unique ID.`,
      });
    } else {
      seenIds.add(parsed.data.id);
    }
  }
  if (invalid.length) {
    return c.json({ error: "invalid_input", message: "One or more engines are invalid.", invalid }, 400);
  }
  try {
    await writeSearchEngines(body.searchEngines);
    return c.json({ success: true });
  } catch (e) {
    return c.json({ error: "invalid_input", message: (e as Error).message }, 400);
  }
});

// DELETE /api/connector/config — remove custom search-engines.json and revert to built-in default
connector.delete("/api/connector/config", async (c) => {
  await resetSearchEngines();
  return c.json({ success: true, usingDefault: true, defaultEngine: defaultEngine() });
});

// POST /api/connector/test-engine — probe a single engine's reachability from Toolpanel
connector.post("/api/connector/test-engine", async (c) => {
  let body: {
    id?: string;
    transport?: string;
    endpoint?: string;
    timeoutMs?: number;
    auth?: { type?: string; tokenEnv?: string; headerName?: string };
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_input", message: "Expected JSON body." }, 400);
  }
  if (!body?.transport || !body?.endpoint) {
    return c.json({ error: "invalid_input", message: "Both `transport` and `endpoint` are required." }, 400);
  }
  const result = await testSearchEngine({
    id: body.id,
    transport: body.transport,
    endpoint: body.endpoint,
    timeoutMs: body.timeoutMs,
    auth: body.auth,
  });
  return c.json(result, 200, { "Cache-Control": "no-store" });
});

// GET /api/connector/config/auto — toolconnector's authoritative pull (open mode: any bearer)
connector.get("/api/connector/config/auto", async (c) => {
  const bearer = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return c.json({ error: "unauthorized" }, 401);

  // Treat the auto-pull itself as a verify-key success (toolpanel's open mode),
  // so the panel can render "connected" right after this call.
  void recordVerifyKey(true, bearer);

  const mtime = await enginesMtime();
  const since = c.req.header("If-Modified-Since");
  if (since) {
    const sinceDate = new Date(since);
    if (!Number.isNaN(sinceDate.getTime()) && Math.floor(sinceDate.getTime() / 1000) >= Math.floor(mtime.getTime() / 1000)) {
      void recordAutoPullOk(true, 0); // count not known on 304; updated next 200
      return new Response(null, { status: 304, headers: { "Last-Modified": mtime.toUTCString() } });
    }
  }
  const engines = await enginesForConnector();
  void recordAutoPullOk(true, engines.length);
  return c.json({ searchEngines: engines }, 200, { "Last-Modified": mtime.toUTCString() });
});
