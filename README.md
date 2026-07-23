# agentbase

Mirror your Claude agent config across every device — skills, plugins, marketplaces, MCP, hooks — through a private git repo, secret-safe and deterministic.

> Not another skills manager: pinned-replay **+** auto cross-device sync **+** per-machine overlay **+** secret-safe **+** deterministic (no LLM merge).

## Quickstart

```bash
npx agentbase init      # connect a private env repo, install the wrapper
npx agentbase push      # snapshot this machine (secret-gated)
npx agentbase apply     # rebuild the env on another machine (additive)
```

Status: **v1 in development.** See `docs/` for the lock schema.

## License

MIT
