import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { isDirectEntry } from "../src/index.js";

describe("isDirectEntry", () => {
  const realFile = process.platform === "win32"
    ? "C:\\pkg\\@toolrator\\toolconnector\\dist\\index.js"
    : "/home/user/.npm/_npx/abc/node_modules/@toolrator/toolconnector/dist/index.js";
  const binSymlink = process.platform === "win32"
    ? "C:\\pkg\\.bin\\toolconnector"
    : "/home/user/.npm/_npx/abc/node_modules/.bin/toolconnector";
  const otherFile = process.platform === "win32"
    ? "C:\\pkg\\tests\\some.test.ts"
    : "/home/user/project/tests/some.test.ts";

  const moduleUrl = pathToFileURL(realFile).href;

  it("returns true when invoked directly by real path", () => {
    assert.equal(isDirectEntry(moduleUrl, realFile), true);
  });

  it("returns true when invoked through a symlink like npx or global npm bin", () => {
    const fakeRealpath = (p: string) => {
      if (p === binSymlink) return realFile;
      throw new Error(`unexpected path: ${p}`);
    };
    assert.equal(isDirectEntry(moduleUrl, binSymlink, fakeRealpath), true);
  });

  it("returns false when imported by another file", () => {
    assert.equal(isDirectEntry(moduleUrl, otherFile, (p) => p), false);
  });

  it("returns false when process.argv[1] is missing", () => {
    assert.equal(isDirectEntry(moduleUrl, undefined), false);
    assert.equal(isDirectEntry(moduleUrl, ""), false);
  });

  it("returns false when realpath fails on a non-matching path", () => {
    const failingRealpath = () => {
      throw new Error("ENOENT");
    };
    assert.equal(isDirectEntry(moduleUrl, binSymlink, failingRealpath), false);
  });
});
