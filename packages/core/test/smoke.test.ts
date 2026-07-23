import { test } from "node:test";
import assert from "node:assert/strict";
import { VERSION, ExitCode } from "../src/index.js";

test("core exposes a version + the exit-code taxonomy", () => {
  assert.equal(typeof VERSION, "string");
  assert.equal(ExitCode.Clean, 0);
  assert.equal(ExitCode.SecretBlocked, 3);
  assert.equal(ExitCode.Error, 4);
});
