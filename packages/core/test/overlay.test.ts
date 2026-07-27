import { test } from "node:test";
import assert from "node:assert/strict";
import { layer, selectShared, type Bucket } from "../src/overlay.js";

test("layer: later bucket wins, nested objects merge", () => {
  const shared = { editorMode: "vim", hooks: { SessionStart: ["a"], SessionEnd: ["b"] } };
  const perMachine = { model: "opus", hooks: { SessionStart: ["local"] } };
  const local = { editorMode: "emacs" };
  assert.deepEqual(layer(shared, perMachine, local), {
    // scalar replaced by the last layer that spoke
    editorMode: "emacs",
    model: "opus",
    // nested object merged key-by-key; the array replaced, never concatenated
    hooks: { SessionStart: ["local"], SessionEnd: ["b"] },
  });
});

test("layer: undefined means no opinion, missing layers are skipped", () => {
  assert.deepEqual(layer({ model: "opus" }, { model: undefined }), { model: "opus" });
  assert.deepEqual(layer(undefined, { a: 1 }, undefined), { a: 1 });
  assert.deepEqual(layer(), {});
});

test("layer: does not mutate its inputs", () => {
  const shared = { hooks: { SessionStart: ["a"] } };
  layer(shared, { hooks: { SessionEnd: ["b"] } });
  assert.deepEqual(shared, { hooks: { SessionStart: ["a"] } });
});

test("selectShared keeps only the committed bucket", () => {
  const items = ["adam-vault", "learned", "handoff"];
  const bucketOf = (n: string): Bucket => (n === "learned" ? "per-machine" : "shared");
  assert.deepEqual(selectShared(items, bucketOf), ["adam-vault", "handoff"]);
});
