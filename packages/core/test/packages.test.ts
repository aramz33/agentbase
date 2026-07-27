// The package runner is the one adapter every other test replaces with a stub, by design: the
// sandbox redirects HOME for agentbase's own path resolution only, so a child process would
// install against the developer's real machine. This file is therefore the module's only
// coverage, and it stays on the single branch that runs no binary at all.
import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * PATH is emptied BEFORE the module is loaded, and the load is dynamic for exactly that reason:
 * `plugins.ts` freezes `{ ...process.env }` into its exec options at evaluation time, and the
 * child resolves its binary from that snapshot rather than from the live environment. A static
 * import here would hand the child the developer's real PATH — and this test would run
 * `claude plugin install` for real on any machine that has it.
 */
async function loadWithoutPath(): Promise<typeof import("../src/store/plugins.js")> {
  process.env.PATH = "";
  return import("../src/store/plugins.js");
}

test("a claude CLI that is not on PATH is reported as that, not as a spawn error", async () => {
  const prev = process.env.PATH;
  try {
    const packages = await loadWithoutPath();

    // ENOENT is what the user cannot act on; naming the missing tool is what they can.
    await assert.rejects(
      packages.installPlugin("context7@official"),
      /`claude` is not on PATH/,
    );
    await assert.rejects(
      packages.ensureMarketplace("https://example.invalid/official.git"),
      /`claude` is not on PATH/,
    );
  } finally {
    process.env.PATH = prev;
  }
});
