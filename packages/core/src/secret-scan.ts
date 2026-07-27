// Pure logic (no FS): the pre-push secret gate. Security-critical, so it lives in its own
// module with its own corpus — never folded into a merge/serialize routine.
// Fail-closed by design: pure-exclude is default-allow, this is the blocking check.
// → wiki/overlay-and-secrets.md
import type { FileEntry } from "./fork-hashing.js";

export interface Hit {
  /** POSIX path relative to the scanned tree. */
  path: string;
  /** 1-indexed. */
  line: number;
  /** which rule fired — shown to the user, never the matched value. */
  rule: string;
}

/**
 * Shannon entropy in bits/char. Random base64/hex secrets land ~4-5.5; a placeholder run
 * (`xxxxxxxx`, `....`) lands ~0. This is what separates a live token from documentation.
 */
export function entropy(s: string): number {
  if (s.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Below this, the body is documentation, not a credential. Measured against the real store. */
const ENTROPY_FLOOR = 3.0;

const PLACEHOLDER = /example|placeholder|your[_-]?|dummy|fake|redacted|sample|changeme|<[^>]*>|\.\.\.|(.)\1{3,}/i;

/**
 * Entropy alone is not enough: `sk-abcdefghijklmnopqrstuvwxyz012345` (a real fixture in the
 * store) has 26 distinct chars and scores ~5.0, because Shannon measures the character
 * *distribution*, not randomness. A hand-typed stand-in walks the alphabet; a real token
 * does not. Chance of a random 34-char base62 token containing a 6-long run is ~1e-8.
 */
function hasSequentialRun(s: string, len = 6): boolean {
  let asc = 1;
  let desc = 1;
  for (let i = 1; i < s.length; i++) {
    const step = s.charCodeAt(i) - s.charCodeAt(i - 1);
    asc = step === 1 ? asc + 1 : 1;
    desc = step === -1 ? desc + 1 : 1;
    if (asc >= len || desc >= len) return true;
  }
  return false;
}

/** `token='path/to/credentials.json'` names where a credential lives — it is not one. */
const NOT_A_VALUE = /^[~.]?\/|\/[^/\s]+\.[a-z]{2,5}$|^\$\{|^os\.environ|^process\.env|^%[A-Z_]+%$/i;

/**
 * `'password': 'external_app_password'` — snake/kebab English words, the shape docs use for
 * a stand-in. No digits, no case mixing: a generated credential effectively never looks
 * like this, so the rule stays narrow.
 */
const WORDS_ONLY = /^[a-z]+([_-][a-z]+)+$/;

/** A token body only counts if it carries real randomness and reads nothing like a stand-in. */
function isLiveSecret(body: string): boolean {
  if (PLACEHOLDER.test(body)) return false;
  if (hasSequentialRun(body)) return false;
  if (NOT_A_VALUE.test(body)) return false;
  if (WORDS_ONLY.test(body)) return false;
  return entropy(body) >= ENTROPY_FLOOR;
}

interface Rule {
  name: string;
  re: RegExp;
  /** capture group holding the secret body; the body decides, the prefix only locates. */
  group: number;
}

// Prefixed vendor tokens. The prefix locates a candidate; `isLiveSecret` on the captured
// body decides. That split is why `sk-ant-xxxxxxxx` in docs passes and a real key does not.
const RULES: readonly Rule[] = [
  { name: "github-token", re: /\bgh[pousr]_([A-Za-z0-9]{20,})/g, group: 1 },
  { name: "anthropic-key", re: /\bsk-ant-(?:api\d\d-)?([A-Za-z0-9_-]{12,})/g, group: 1 },
  // `(?!ant-)` so an Anthropic key reports once, under its own rule, not twice.
  { name: "openai-key", re: /\bsk-(?!ant-)(?:proj-)?([A-Za-z0-9_-]{20,})/g, group: 1 },
  { name: "aws-access-key", re: /\b(AKIA[0-9A-Z]{16})\b/g, group: 1 },
  { name: "slack-token", re: /\bxox[baprs]-([A-Za-z0-9-]{10,})/g, group: 1 },
  { name: "google-api-key", re: /\b(AIza[A-Za-z0-9_-]{35})\b/g, group: 1 },
];

/**
 * `token = "…"` / `"apiKey": "…"` — the catch-all for shapes no vendor prefix covers.
 * `["'`]?` after the key name is load-bearing: without it the JSON form `"api_key": "…"`
 * never matches (the key's own closing quote sits before the colon), which would blind the
 * gate to exactly the file type most likely to hold a credential.
 */
const ASSIGNMENT =
  /\b(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?key)\b["'`]?\s*[:=]\s*["'`]([^"'`\n]{16,})["'`]/gi;

/** A PEM header alone is a string literal in a test; a real key has a base64 body under it. */
const PEM_HEADER = /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/;
const PEM_BODY = /^[A-Za-z0-9+/=]{40,}\s*$/;

/** Binary blobs (images, archives) carry no reviewable secrets and blow up line-splitting. */
function isBinary(content: Buffer): boolean {
  return content.subarray(0, 8000).includes(0);
}

/**
 * Scan a staged tree. Any hit blocks the push (exit 3).
 *
 * ponytail: line-oriented regex, no AST or git-history walk. It reads what is about to be
 * committed, which is exactly the gate's job — upgrade to a real detect-secrets baseline
 * only if the corpus outgrows this.
 */
export function scan(files: readonly FileEntry[]): Hit[] {
  const hits: Hit[] = [];
  for (const file of files) {
    if (isBinary(file.content)) continue;
    const lines = file.content.toString("utf8").split("\n");
    lines.forEach((line, i) => {
      for (const rule of RULES) {
        rule.re.lastIndex = 0;
        for (const m of line.matchAll(rule.re)) {
          const body = m[rule.group];
          if (body && isLiveSecret(body)) hits.push({ path: file.path, line: i + 1, rule: rule.name });
        }
      }
      for (const m of line.matchAll(ASSIGNMENT)) {
        const body = m[1];
        if (body && isLiveSecret(body)) hits.push({ path: file.path, line: i + 1, rule: "assigned-secret" });
      }
      // PEM: header on this line, base64 body within the next few (blank lines / headers between).
      if (PEM_HEADER.test(line) && lines.slice(i + 1, i + 5).some((l) => PEM_BODY.test(l))) {
        hits.push({ path: file.path, line: i + 1, rule: "private-key" });
      }
    });
  }
  return hits;
}

/** One line per hit, path:line + rule. Never echoes the matched value. */
export function format(hits: readonly Hit[]): string {
  return hits.map((h) => `  ${h.path}:${h.line}  ${h.rule}`).join("\n");
}
