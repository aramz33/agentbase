# Skill folder-hash normalization

Fingerprint of a skill folder. Recorded at push, compared at apply — the input to fork-guard.
Implementation: `packages/core/src/fork-hashing.ts` (pure, no FS). The directory walk that feeds it
is the adapter's (`store/claude.ts:readSkillFiles`).

## Algorithm `v1`

1. **Exclude** volatile paths: any path segment equal to `.git`, and the basenames `.DS_Store`,
   `Thumbs.db`.
2. **Normalize content**: `CRLF` → `LF`. A checkout on a CRLF machine fingerprints identically.
3. **Digest each file**: `sha256(normalized content)`, hex.
4. **Order**: sort surviving entries by relative path, bytewise (`/`-separated, POSIX).
5. **Manifest**: join `<path>\0<digest>\n` over the sorted entries.
6. **Result**: `v1:<sha256(manifest) hex>`.

Empty folder → `v1:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`
(the sha256 of the empty manifest).

## Why the `v1:` prefix

Every recorded baseline embeds the algorithm that produced it. Without the tag, changing
normalization would restate every stored hash as drift at once — and under fork-guard, every skill
would silently read diverged and apply would skip everything. Tagged, apply can detect the version
gap and demand a re-baseline instead. A future change means `v2` + a migration, never a silent
reinterpretation of existing hashes.

## Non-goals

- **File modes are not hashed.** Skills are markdown; an exec bit flip is invisible to the
  fingerprint. Revisit only if skills start shipping scripts that must stay executable.
- **Symlinks inside a skill folder are skipped, not followed.** No cycle handling until a real
  skill ships one.
- **No parity with the installer's `.skill-lock.json` hash.** Different algorithm, deliberately —
  copying that value would misclassify every pristine skill as forked. Parity is
  agentbase-internal: the same function computes both sides of every comparison.

## What the hash is compared against

Not upstream. The baseline is **the bytes agentbase last wrote to this machine**; the repo hash is
the fallback when no local baseline exists. See `classify()` and `wiki/fork-hashing.md`.
