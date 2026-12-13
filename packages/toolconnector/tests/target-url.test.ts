import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTargetUrl, resolveTarget } from "../src/mcp-client.js";

describe("scheme-less target URL normalization", () => {
  test("accepts public host+path URLs without https://", () => {
    assert.equal(normalizeTargetUrl("toolrator.org/mcp"), "https://toolrator.org/mcp");
    assert.equal(normalizeTargetUrl("kuzgen.com/api/mcp"), "https://kuzgen.com/api/mcp");
    assert.equal(normalizeTargetUrl("mcp.example.com:8443/v1/mcp?x=1"), "https://mcp.example.com:8443/v1/mcp?x=1");
    const resolved = resolveTarget("toolrator.org/mcp");
    assert.equal(resolved.url, "https://toolrator.org/mcp");
    assert.equal(resolved.originalTarget, "toolrator.org/mcp");
  });

  test("uses http:// for localhost and loopback without scheme", () => {
    assert.equal(normalizeTargetUrl("localhost:8080/mcp"), "http://localhost:8080/mcp");
    assert.equal(normalizeTargetUrl("127.0.0.1:3000/mcp"), "http://127.0.0.1:3000/mcp");
  });

  test("preserves explicit http(s) URLs untouched", () => {
    assert.equal(normalizeTargetUrl("https://toolrator.org/mcp"), "https://toolrator.org/mcp");
    assert.equal(normalizeTargetUrl("http://localhost:8080/mcp"), "http://localhost:8080/mcp");
  });

  test("rejects bare domains (handled by domain discovery), non-http schemes, and invalid strings", () => {
    assert.equal(normalizeTargetUrl("allbirds.com"), null);
    assert.equal(normalizeTargetUrl("ftp://example.com/mcp"), null);
    assert.equal(normalizeTargetUrl("javascript:alert(1)"), null);
    assert.equal(normalizeTargetUrl("file:///etc/passwd"), null);
    assert.equal(normalizeTargetUrl("plainword"), null);
    assert.equal(normalizeTargetUrl("not a url/mcp"), null);
    assert.throws(() => resolveTarget("ftp://example.com/mcp"), /Invalid target/);
  });
});
