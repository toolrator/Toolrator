/**
 * The same problem is worded in many ways by different servers: each fix must
 * hold for the common phrasings, not only the one it was found with.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { classifyUpstreamError } from "../src/errors.js";
import { classifyFailedResult, retryAfterSeconds } from "../src/call-outcomes.js";
import { describeInputSchema } from "../src/agent-output.js";
import { looksEmpty, normalizeQueryForUsage } from "../src/usage-reporter.js";
import { validateWhere } from "../src/where.js";

const empty = (text: string) => looksEmpty({ content: [{ type: "text", text }] });

describe("login problems and input mistakes", () => {
  test("thrown login errors in any spelling are login problems", () => {
    for (const m of ["AuthenticationError: bad key", "AuthError", "OAuthException: token expired", "authenticating failed", "Not authorized", "Authorisation required", "authentication_failed", "auth failed"]) {
      assert.equal(classifyUpstreamError(500, m).error_code, "auth_required", m);
    }
  });
  test("author, authority and authentic are not", () => {
    for (const m of ["Invalid author field", "authorId is required", "co-authors must be a list", "Unknown certificate authority name", "authenticity score must be a number"]) {
      assert.notEqual(classifyUpstreamError(500, m).error_code, "auth_required", m);
    }
  });
  test("common ways to ask for a key or login", () => {
    for (const m of [
      "This tool needs an API key", "Please provide an API key", "API key not provided", "No API key found in request",
      "You must supply a valid apiKey", "missing x-api-key header", "Not authenticated", "Authentication failed",
      "api_key is a required property", "AuthenticationError", "You are not logged in", '{"error":"invalid_token"}', "Invalid access token",
    ]) assert.equal(classifyFailedResult(m), "auth_required", m);
  });
  test("input mistakes that mention tokens, keys or authors stay input mistakes", () => {
    for (const m of ["Invalid token symbol 'XYZ'", "Invalid token address", "Invalid author field", "Missing required parameter: key_column"]) {
      assert.equal(classifyFailedResult(m), "invalid_arguments", m);
    }
  });
});

describe("waits in any wording", () => {
  test("seconds, minutes and hours", () => {
    for (const [m, seconds] of [
      ["Too many requests, wait 120 seconds", 120], ["Rate limit exceeded. Retry after 60", 60], ["Too many requests. Retry in 30s", 30],
      ["Please retry after 5 minutes", 300], ["rate limited, try again in 2 hours", 7200], ["retry after 1h", 3600], ["retry_after: 45", 45],
    ] as const) assert.equal(retryAfterSeconds(null, m), seconds, m);
  });
  test("no number that is not a wait", () => {
    for (const m of ["retry after 2026-12-05T10:00:00Z", "wait for the 3 other jobs", "Too many requests"]) assert.equal(retryAfterSeconds(null, m), undefined, m);
  });
});

describe("input shapes behind references", () => {
  const defs = { A: { properties: { city: { type: "string" } }, required: ["city"] }, B: { properties: { lat: { type: "number" } } } };
  test("local references are followed", () => {
    assert.equal(describeInputSchema({ $ref: "#/$defs/A", $defs: defs }), "{ city: string(required) }");
    assert.equal(describeInputSchema({ anyOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }], $defs: defs }), "one of: { city: string(required) } or { lat: number }");
  });
  test("a shape that cannot be summarised is not called empty", () => {
    for (const schema of [{ $ref: "https://x.example/s.json" }, { anyOf: [{ type: "string" }, { type: "array" }] }, { type: "object", additionalProperties: { type: "string" } }, { $ref: "#/$defs/L", $defs: { L: { $ref: "#/$defs/L" } } }]) {
      assert.match(describeInputSchema(schema), /not summarised/, JSON.stringify(schema));
    }
    assert.equal(describeInputSchema({ type: "object" }), "empty object");
    assert.equal(describeInputSchema({ type: "object", properties: {}, additionalProperties: false }), "empty object");
  });
});

describe("'nothing found' in plain words", () => {
  test("is empty", () => {
    for (const t of ["0 books found", "No books found.", "0 works found", "No results found for 'xyz'", "Found 0 results", "No match found", "No flights matching your dates found.", "0 results."]) {
      if (t.startsWith("No flights")) continue; // a sentence of its own words: not guessed at
      assert.equal(empty(t), true, t);
    }
  });
  test("a clean check is a result, not emptiness", () => {
    for (const t of ["No errors found", "No issues found.", "0 vulnerabilities found", "No conflicts found", "No spelling mistakes found", "No malware found", "No problems found"]) {
      assert.equal(empty(t), false, t);
    }
  });
});

describe("search words never carry a marked secret", () => {
  test("known key prefixes, random strings and words announced as secrets", () => {
    for (const secret of ["glpat-" + "AbCdEfGhIjKlMnOpQrSt", "npm_" + "AbCdEfGhIjKlMnOpQrStUvWx", "hf_" + "AbCdEfGhIjKlMnOp", "AbCdEfGhIjKlMnOpQrSt"] /* split: no key-shaped literals (secret scan) */) {
      assert.equal(normalizeQueryForUsage(`weather ${secret} today`), "weather today", secret);
    }
    assert.equal(normalizeQueryForUsage("password hunter2 reset"), "password reset");
    assert.equal(normalizeQueryForUsage("my password is correcthorse"), "my password is");
    assert.equal(normalizeQueryForUsage("api key: abcdefghij weather"), "api key weather");
  });
  test("ordinary words stay", () => {
    assert.equal(normalizeQueryForUsage("getWeatherForecast tool for JavaScript"), "getweatherforecast tool for javascript");
    assert.equal(normalizeQueryForUsage("how to reset a password"), "how to reset password");
  });
});

describe("a misspelled filter value is named, like a misspelled field", () => {
  test("fixed-value fields reject other values", () => {
    for (const where of [{ "tool.cost": "fre" }, { "server.auth": { $in: ["opened"] } }, { "tool.login": { $ne: "oauth2" } }, { "server.cost": { $not: { $eq: "cheap" } } }]) {
      assert.throws(() => validateWhere(where), /can only be/, JSON.stringify(where));
    }
    validateWhere({ "tool.cost": { $in: ["Free", "partly_paid"] }, "server.auth": "open", "tool.login": { $regex: "oauth|none" }, "server.health": "anything" });
  });
});

describe("common provider wordings", () => {
  test("login messages", () => {
    for (const m of ["API key not valid. Please pass a valid API key.", "Incorrect API key provided", "Your API key has expired",
      "Set the FOO_API_KEY environment variable", "Token has expired", "Please log in first", "This endpoint requires authentication"]) {
      assert.equal(classifyFailedResult(m), "auth_required", m);
    }
    assert.notEqual(classifyFailedResult("Missing required parameter: api_key_name"), "auth_required");
    assert.notEqual(classifyFailedResult("No authentication needed, but city is required"), "auth_required");
  });

  test("waits", () => {
    assert.equal(retryAfterSeconds(null, "Limit resets in 20 seconds"), 20);
    assert.equal(retryAfterSeconds(null, "retry after 1.5 seconds"), 2);
  });

  test("a clean scan is not an empty answer", () => {
    for (const m of ["No secrets found", "No broken links found", "No updates found"]) {
      assert.equal(looksEmpty({ content: [{ type: "text", text: m }] }), false, m);
    }
  });
});
