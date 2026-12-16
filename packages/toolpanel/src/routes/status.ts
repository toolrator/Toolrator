import { Hono } from "hono";
import { config } from "../config.js";
import { enginesForConnector, hasCustomEnginesFile } from "../storage.js";
import { getWhoami } from "../whoami.js";
import { upstreamHealth } from "../lib/http.js";

export const status = new Hono();

// GET /api/status — overall toolpanel status, used by the status refresh button and health checks.
status.get("/api/status", async (c) => {
  const [whoami, upstream, effectiveEngines] = await Promise.all([
    getWhoami(),
    upstreamHealth(),
    enginesForConnector(),
  ]);
  return c.json({
    toolpanel: {
      publicUrl: config.publicUrl,
      apiKeyConfigured: config.apiKey.trim() !== "",
      usingDefaultEngine: !hasCustomEnginesFile(),
      activeEngineCount: effectiveEngines.filter((e) => e.enabled !== false).length,
      totalEngineCount: effectiveEngines.length,
    },
    toolconnector: {
      state: whoami.state,
      connected: whoami.connected,
      firstSeenAt: whoami.firstSeenAt,
      lastSeenAt: whoami.lastSeenAt,
      lastVerifyKeyAt: whoami.lastVerifyKeyAt,
      lastVerifyKeyOk: whoami.lastVerifyKeyOk,
      lastAutoPullAt: whoami.lastAutoPullAt,
      lastAutoPullOk: whoami.lastAutoPullOk,
      lastEngineCount: whoami.lastEngineCount,
      verifyKeyCount: whoami.verifyKeyCount,
      bearerPrefix: whoami.bearerPrefix,
      lastErrorReason: whoami.lastErrorReason,
      lastErrorAt: whoami.lastErrorAt,
    },
    searchEngine: {
      reachable: upstream.ok,
      backend: upstream.backend,
      documentCount: upstream.documentCount,
      baseUrl: config.searchEngineBaseUrl,
    },
  }, 200, { "Cache-Control": "no-store" });
});
