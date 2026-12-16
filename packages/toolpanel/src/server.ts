#!/usr/bin/env node

import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config } from "./config.js";
import { auth } from "./routes/auth.js";
import { connector } from "./routes/connector.js";
import { search } from "./routes/search.js";
import { landing } from "./routes/landing.js";
import { panelConnector } from "./routes/panel-connector.js";
import { panelSearch } from "./routes/panel-search.js";
import { panelSearchAdmin } from "./routes/panel-search-admin.js";
import { status } from "./routes/status.js";
import { wellKnown } from "./routes/well-known.js";
import { renderFaviconSvg } from "./views/brand.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(__dirname, "..", "public");
const FAVICON_SVG = renderFaviconSvg();

const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
};

/**
 * Build the fully-mounted Hono app without starting the HTTP listener.
 * Exported so tests (and any embedded use) can exercise every route via
 * app.request() — the same testability seam toolhub's createApp() provides.
 */
export function createApp(): Hono {
  const app = new Hono();

  app.get("/favicon.svg", () =>
    new Response(FAVICON_SVG, {
      status: 200,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" },
    }),
  );
  app.get("/favicon.ico", () =>
    new Response(FAVICON_SVG, {
      status: 200,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" },
    }),
  );

  // Static assets at /static/*
  app.get("/static/*", async (c) => {
    const rel = c.req.path.replace(/^\/static\//, "");
    if (!rel) return c.notFound();
    const normalized = rel.replace(/\\/g, "/");
    const abs = resolve(publicDir, normalized);
    if (abs !== publicDir && !abs.startsWith(publicDir + sep)) {
      return c.notFound();
    }
    try {
      const buf = await readFile(abs);
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": MIME[extname(abs).toLowerCase()] ?? "application/octet-stream",
          "Cache-Control": "no-cache",
        },
      });
    } catch {
      return c.notFound();
    }
  });

  app.route("/", wellKnown);
  app.route("/", auth);
  app.route("/", connector);
  app.route("/", search);
  app.route("/", status);
  app.route("/", landing);
  app.route("/", panelConnector);
  app.route("/", panelSearch);
  app.route("/", panelSearchAdmin);

  app.notFound((c) => c.json({ error: "not_found", path: c.req.path }, 404));
  app.onError((err, c) => {
    console.error("[toolpanel] unhandled:", err);
    return c.json({ error: "server_error", message: (err as Error).message }, 500);
  });

  return app;
}

/**
 * True when this module is the CLI entry point — resolves symlinks so
 * `npx @toolrator/toolpanel` via `node_modules/.bin/toolpanel` starts cleanly.
 */
export function isDirectEntry(
  moduleUrl: string,
  argv1: string | undefined,
  resolveRealPath: (p: string) => string = realpathSync,
): boolean {
  if (!argv1) return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try {
    return moduleUrl === pathToFileURL(resolveRealPath(argv1)).href;
  } catch {
    return false;
  }
}

if (isDirectEntry(import.meta.url, process.argv[1])) {
  const app = createApp();
  serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    console.log(`\n  Toolpanel`);
    console.log(`  → http://${config.host}:${info.port}`);
    console.log(`  → public URL:    ${config.publicUrl}`);
    console.log(`  → liveness:      ${config.publicUrl}/.well-known/toolpanel-alive`);
    console.log(`  → search engine: ${config.searchEngineBaseUrl}`);
    console.log(`  → config dir:    ${config.configDir}\n`);
    if (config.host !== "127.0.0.1" && config.host !== "localhost") {
      console.warn(`  WARNING: toolpanel has NO authentication; binding HOST=${config.host} exposes it.\n`);
    }
  });
}
