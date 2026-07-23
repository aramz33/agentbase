# Skill folder-hash normalization

Placeholder — the exact, versioned spec is authored in the `fork-hashing` leaf.

Intent (from `wiki/fork-hashing.md`): hash = folder tree of file paths + content digests, **normalized** — exclude volatile/OS files (`.DS_Store`), stable path ordering, LF-normalized. Recomputed independently of the original installer's algorithm; parity is agentbase-internal (recorded at push, compared at apply).
