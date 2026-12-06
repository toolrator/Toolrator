import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { classifyFailedResult, looksLikeErrorAnswer, resultText } from "../src/call-outcomes.js";

describe("classifyFailedResult", () => {
  test("walls come first", () => {
    assert.equal(classifyFailedResult("HTTP 402 Payment Required"), "payment_required");
    assert.equal(classifyFailedResult("Unauthorized: missing API key"), "auth_required");
  });

  test("'no matches' is not a server error", () => {
    assert.equal(classifyFailedResult("No matches found"), "empty");
    assert.equal(classifyFailedResult("No results found for 'xyzzy'"), "empty");
    assert.equal(classifyFailedResult("City not found"), "empty");
  });

  test("rejected arguments and unknown tools are the caller's mistake", () => {
    assert.equal(classifyFailedResult("Invalid arguments: 'city' is required"), "invalid_arguments");
    assert.equal(classifyFailedResult("Missing parameter lat"), "invalid_arguments");
    assert.equal(classifyFailedResult("Unknown tool: get_weater"), "tool_not_found");
  });

  test("anything else is a server error", () => {
    assert.equal(classifyFailedResult("Internal server error"), "server_error");
    assert.equal(classifyFailedResult("upstream timed out"), "server_error");
  });
});

describe("looksLikeErrorAnswer", () => {
  test("recognises an error sent as a normal answer", () => {
    assert.equal(looksLikeErrorAnswer('{"error":"Invalid API key"}'), true);
    assert.equal(looksLikeErrorAnswer('{"success":false,"message":"nope"}'), true);
    assert.equal(looksLikeErrorAnswer('{"error":{"code":401,"message":"bad token"}}'), true);
    assert.equal(looksLikeErrorAnswer("Error: rate limit exceeded"), true);
    assert.equal(looksLikeErrorAnswer("Unauthorized - key missing"), true);
  });

  test("leaves real answers alone, whatever words they contain", () => {
    assert.equal(looksLikeErrorAnswer('{"results":[{"title":"Error handling in Go"}]}'), false);
    assert.equal(looksLikeErrorAnswer('{"error":null,"data":{"temp":12}}'), false);
    assert.equal(looksLikeErrorAnswer('{"success":true,"error":"none"}'), false);
    assert.equal(looksLikeErrorAnswer('{"data":{"temp":12},"error":"partial"}'), false);
    assert.equal(looksLikeErrorAnswer("The error rate fell to 2%."), false);
    assert.equal(looksLikeErrorAnswer("Errors: 0"), false);
    assert.equal(looksLikeErrorAnswer(""), false);
    assert.equal(looksLikeErrorAnswer("x".repeat(3000)), false);
    assert.equal(looksLikeErrorAnswer("not json {"), false);
  });
});

test("resultText joins the text parts and ignores other parts", () => {
  assert.equal(resultText({ content: [{ type: "text", text: "a" }, { type: "image", data: "…" }, { type: "text", text: "b" }] }).trim(), "a  b");
  assert.equal(resultText(undefined), "");
});

test("an invalid key is a login problem, not a bad argument", async () => {
  const { classifyFailedResult: c, endedUnclear } = await import("../src/call-outcomes.js");
  assert.equal(c("Invalid API key"), "auth_required");
  assert.equal(c("Invalid token"), "auth_required");
  assert.equal(c("invalid credentials"), "auth_required");
  assert.equal(endedUnclear("This operation was aborted"), true);
  assert.equal(endedUnclear("read ECONNRESET"), true);
  assert.equal(endedUnclear("connect ECONNREFUSED 127.0.0.1:1"), false);
  assert.equal(endedUnclear("getaddrinfo ENOTFOUND x.example"), false);
  assert.equal(endedUnclear("something odd"), false);
});
