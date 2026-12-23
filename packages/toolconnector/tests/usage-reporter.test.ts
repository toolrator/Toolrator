/**
 * Call-outcome reporting for ranking: only after the user's yes, minimal by construction.
 * These tests pin the privacy rules (what may leave the machine) and the
 * agent-aware rules (only calls to servers found through search count).
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UsageReporter,
  looksEmpty,
  normalizeQueryForUsage,
  reportableTarget,
} from "../src/usage-reporter.js";

describe("what may leave the machine", () => {
  test("queries lose e-mail addresses, URLs, numbers and symbols", () => {
    assert.equal(normalizeQueryForUsage("Send an email to john.doe@example.com about order #12345"), "send an email to about order");
    assert.equal(normalizeQueryForUsage("price of https://shop.example/p/42?ref=x NOW!"), "price of now");
    assert.equal(normalizeQueryForUsage("a b c d e f g h i j k l m n o p q r s t u v w x y z").split(" ").length <= 10, true);
  });

  test("queries keep every language and lose what looks like a key", () => {
    assert.equal(normalizeQueryForUsage("Wetter in München für Zürich"), "wetter in münchen für zürich");
    assert.equal(normalizeQueryForUsage("天气预报 北京"), "天气预报 北京");
    assert.equal(normalizeQueryForUsage("recherche météo à Paris"), "recherche météo paris");
    // Fake keys are split so secret scanners do not report this file.
    for (const secret of ["sk-" + "live-AbCdEfGhIjKlMnOp", "ghp_AbCdEfGhIjKl", "AKIA" + "IOSFODNN7EXAMPLE","a1b2c3d4e5f6", "token=abcdefgh", "(sk-proj-qwertyuiop)", "abcdefghijklmnopqrstuvwxyzabcdefgh"]) {
      assert.equal(normalizeQueryForUsage(`weather ${secret} today`), "weather today", secret);
    }
    assert.equal(normalizeQueryForUsage("Authorization: Bearer abcDEFghiJKL weather"), "authorization weather");
    assert.equal(normalizeQueryForUsage("image-generation-and-editing for mp4 and s3"), "image generation and editing for mp and");
  });

  test("targets lose query strings and credentials", () => {
    assert.equal(reportableTarget("https://API.example.com/mcp/?token=secret#x"), "https://api.example.com/mcp");
    assert.equal(reportableTarget("https://user:pass@example.com/mcp"), null);
    assert.equal(reportableTarget("not a url"), null);
  });

  test("empty results are recognised only for obviously empty answers", () => {
    assert.equal(looksEmpty({ content: [] }), true);
    assert.equal(looksEmpty({ content: [{ type: "text", text: "[]" }] }), true);
    assert.equal(looksEmpty({ content: [{ type: "text", text: "No results found." }] }), true);
    assert.equal(looksEmpty({ content: [{ type: "text", text: "Vienna 48.2, 16.37" }] }), false);
    assert.equal(looksEmpty({ content: [{ type: "image", data: "x" }] }), false);
  });
});

describe("UsageReporter", () => {
  function setup(enabled = true) {
    const dir = mkdtempSync(join(tmpdir(), "tc-usage-"));
    const sent: any[] = [];
    const reporter = new UsageReporter({
      endpoint: "https://upstream.example/api/usage/outcomes",
      enabled,
      version: "0.5.0",
      configDir: dir,
      fetchImpl: (async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }) as any,
    });
    return { dir, sent, reporter, done: () => { reporter.stop(); rmSync(dir, { recursive: true, force: true }); } };
  }

  test("only calls to servers offered by a search are reported, with rank and scrubbed query", async () => {
    const { sent, reporter, done } = setup();
    try {
      reporter.searches.remember("weather in Vienna for bob@x.io", [{ target: "https://met.example/mcp", rank: 2 }]);
      reporter.report("https://met.example/mcp/", "get_forecast", "ok");
      reporter.report("https://private.internal/mcp", "secret_tool", "ok"); // never searched: dropped
      await reporter.flush();
      assert.equal(sent.length, 1);
      const body = sent[0];
      assert.deepEqual(Object.keys(body).sort(), ["events", "install", "v"]);
      assert.deepEqual(body.events, [{ target: "https://met.example/mcp", tool: "get_forecast", outcome: "ok", rank: 2, query: "weather in vienna for" }]);
      assert.match(body.install, /^[0-9a-f-]{36}$/);
    } finally { done(); }
  });

  test("turned off: nothing is queued, sent or shown", async () => {
    const { sent, reporter, done } = setup(false);
    try {
      reporter.searches.remember("weather", [{ target: "https://met.example/mcp", rank: 1 }]);
      reporter.report("https://met.example/mcp", "get_forecast", "ok");
      await reporter.flush();
      assert.equal(sent.length, 0);
      assert.equal(reporter.pending, 0);
    } finally { done(); }
  });

  test("a looping agent cannot flood: the queue stays bounded", () => {
    const { reporter, done } = setup();
    try {
      reporter.searches.remember("weather", [{ target: "https://met.example/mcp", rank: 1 }]);
      for (let i = 0; i < 5000; i++) reporter.report("https://met.example/mcp", "get_forecast", "ok");
      assert.ok(reporter.pending <= 500);
    } finally { done(); }
  });
});

describe("success answers without data", () => {
  test("a data field that is null, with only envelope fields around it, is empty", () => {
    const duvera = { decision: "approved", output: { result: null }, capability_token: "eyJ.x.y" };
    assert.equal(looksEmpty({ content: [{ type: "text", text: JSON.stringify(duvera) }] }), true);
    assert.equal(looksEmpty({ structuredContent: { status: "ok", results: [] }, content: [{ type: "text", text: "see structured" }] }), true);
  });
  test("an empty result list, nothing found or a missing analysis is empty", () => {
    for (const text of [
      '{"total":0,"works":[]}', '{"count":0,"items":[]}', '{"works":[]}', '{"query":"x","limit":10,"total":0,"books":[]}',
      '{"found":false}', '{"status":"no_analysis"}', '{"status":"not_found"}',
    ]) {
      assert.equal(looksEmpty({ content: [{ type: "text", text }] }), true, text);
    }
  });
  test("acknowledgements and real values are not empty", () => {
    assert.equal(looksEmpty({ content: [{ type: "text", text: '{"success":true}' }] }), false);
    assert.equal(looksEmpty({ content: [{ type: "text", text: '{"result":null,"celsius":1.5}' }] }), false);
    assert.equal(looksEmpty({ content: [{ type: "text", text: '{"count":0}' }] }), false, "a zero count on its own is an answer");
    assert.equal(looksEmpty({ content: [{ type: "text", text: '{"total":0,"currency":"EUR"}' }] }), false);
    assert.equal(looksEmpty({ content: [{ type: "text", text: '{"created":true,"tags":[]}' }] }), false);
    assert.equal(looksEmpty({ content: [{ type: "text", text: '{"status":"no_issues"}' }] }), false);
    assert.equal(looksEmpty({ structuredContent: { data: { lat: 52.5, lon: 13.4 } }, content: [{ type: "text", text: "x" }] }), false);
  });
});

describe("auth_kind and credentialed reporting", () => {
  test("reports auth_kind only on auth_required and preserves credentialed flag", async () => {
    const sent: Array<{ events: Array<Record<string, unknown>> }> = [];
    const dir = mkdtempSync(join(tmpdir(), "tc-usage-meta-"));
    try {
      const r = new UsageReporter({
        endpoint: "https://usage.example/events",
        enabled: true,
        version: "0.5.12",
        configDir: dir,
        persist: false,
        fetchImpl: async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)));
          return new Response(null, { status: 204 });
        },
      });
      r.searches.remember("weather", [{ target: "https://a.example/mcp", rank: 1 }]);
      r.report("https://a.example/mcp", "get_weather", "auth_required", { auth_kind: "oauth", credentialed: false });
      r.report("https://a.example/mcp", "get_weather", "ok", { auth_kind: "oauth", credentialed: true });
      await r.flush();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].events[0].auth_kind, "oauth");
      assert.equal(sent[0].events[0].credentialed, false);
      assert.equal("auth_kind" in sent[0].events[1], false);
      assert.equal(sent[0].events[1].credentialed, true);
      r.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
