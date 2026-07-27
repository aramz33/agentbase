import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, entropy, format } from "../src/secret-scan.js";
import type { FileEntry } from "../src/fork-hashing.js";

const f = (path: string, text: string): FileEntry => ({ path, content: Buffer.from(text, "utf8") });

// A real-shaped token: random base62, no sequential runs, no stand-in words.
const LIVE_GH = "ghp_aB3xY9zQ7mK2pL5vN8rT4wS6dF1gH0jC2eR";

test("blocks live vendor tokens", () => {
  const hits = scan([
    f("a.md", `GITHUB_TOKEN=${LIVE_GH}`),
    f("b.md", "sk-ant-api03-Rk9mQ2xZ7vB4nT6yU8iO0pA3sD5fG1hJ2kL4zX6cV8bN"),
    f("c.env", "AWS=AKIA4KJH2NBV6QW8ZXCR"),
    f("d.md", "xoxb-9f3K2mQ7vZ1nR8tY4uI6oP0aS5dF"),
  ]);
  assert.deepEqual(hits.map((h) => h.rule).sort(), [
    "anthropic-key", "aws-access-key", "github-token", "slack-token",
  ]);
});

test("blocks a PEM key only when a real body follows the header", () => {
  const real = scan([f("k.pem", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAA\n")]);
  assert.equal(real.length, 1);
  assert.equal(real[0]!.rule, "private-key");

  // the shape that actually lives in the store: a header inside a test fixture string
  const fixture = scan([f("t.py", 'body = ("before\\n-----BEGIN OPENSSH PRIVATE KEY-----\\n"')]);
  assert.deepEqual(fixture, []);
});

test("blocks a secret assigned to a credential-ish key", () => {
  const hits = scan([f("cfg.json", '"api_key": "Qx7Rv2ZmK9pL4tN6yB8wD3fH5jC1gS0a"')]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.rule, "assigned-secret");
});

// Regression corpus: every one of these is a REAL line from ~/.agents/skills that the first
// draft blocked. Untuned, the very first `agentbase push` exits 3 with no way forward.
test("real-store false positives stay clean", () => {
  const hits = scan([
    // entropy ~5.0 but walks the alphabet — a hand-typed stand-in, not a token
    f("autoskill/tests/test_e2e.py", '"email alice@example.com password sk-abcdefghijklmnopqrstuvwxyz012345")'),
    f("autoskill/tests/test_redact.py", '"GITHUB_TOKEN=ghp_thesecret1234567890abcdefghij",'),
    // a path to a credential file is not a credential
    f("vaex/references/io_operations.md", "fs = gcsfs.GCSFileSystem(token='path/to/credentials.json')"),
    // snake_case English words are how docs write a stand-in credential
    f("labarchive-integration/references/api_reference.md", "    'password': 'external_app_password'"),
    // documented placeholders
    f("open-notebook/references/configuration.md", '"api_key": "sk-ant-..."'),
    f("d.md", "ANTHROPIC_API_KEY=sk-ant-xxxxxxxxxxxxxxxxxxxxxx"),
    f("e.md", 'token = "YOUR_TOKEN_HERE"'),
    // a sha256 in a doc matches no rule and must not be inferred into one
    f("docs/hash-normalization.md", "v1:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"),
    f("f.md", "ordinary prose about tokens, secrets and passwords"),
  ]);
  assert.deepEqual(hits, []);
});

test("sequential-run guard does not swallow a live token", () => {
  // the guard is the reason the fixtures above pass — prove it still blocks the real thing
  assert.equal(scan([f("a.md", LIVE_GH)]).length, 1);
});

test("binary files are skipped, not decoded", () => {
  assert.deepEqual(scan([{ path: "img.png", content: Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]) }]), []);
});

test("entropy separates random from repeated", () => {
  assert.ok(entropy("aB3xY9zQ7mK2pL5vN8rT4wS6dF1gH0jC2eR") > 4.5);
  assert.equal(entropy("xxxxxxxxxxxxxxxxxxxx"), 0);
});

test("format reports path:line + rule, never the value", () => {
  const out = format(scan([f("a.md", `T=${LIVE_GH}`)]));
  assert.match(out, /a\.md:1\s+github-token/);
  assert.ok(!out.includes(LIVE_GH));
});
