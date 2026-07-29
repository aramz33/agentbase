import { test } from "node:test";
import assert from "node:assert/strict";
import { isInteractive } from "../src/tty.js";

test("interactive requires both streams, not stdin alone", () => {
  assert.equal(isInteractive({ isTTY: true }, { isTTY: true }), true);
  assert.equal(isInteractive({ isTTY: true }, { isTTY: false }), false, "a question nobody can read");
  assert.equal(isInteractive({ isTTY: false }, { isTTY: true }), false, "an answer nobody can give");
  assert.equal(isInteractive({ isTTY: false }, { isTTY: false }), false);
});

test("a pipe reports no isTTY at all, and absent is not interactive", () => {
  // node leaves `isTTY` undefined on a pipe rather than setting it false — a truthiness check
  // would agree here by accident, and disagree the day a stream reports something else.
  assert.equal(isInteractive({}, {}), false);
  assert.equal(isInteractive({ isTTY: undefined }, { isTTY: undefined }), false);
});
