# LocalBridge Architecture

## Component overview

```
┌─────────────────────┐   Bearer    ┌────────────────────────┐
│ Local agent CLI/SDK │ ──────────▶ │ Daemon HTTP+WS         │
└─────────────────────┘ 127.0.0.1   │  apps/daemon/src       │
                                    └────────────┬───────────┘
                          x-secret               │
┌─────────────────────┐   header                 │  WS frames
│ Extension popup +   │ ───────────▶             │  (origin-checked,
│ side panel          │                          │   masked, capped)
└─────────────────────┘                          ▼
                                    ┌────────────────────────┐
                                    │ Extension service      │
                                    │ worker (MV3)           │
                                    │ apps/extension/src     │
                                    └────────────┬───────────┘
                                                 │  CDP via
                                                 │  chrome.debugger
                                                 ▼
                                    ┌────────────────────────┐
                                    │ Chromium browser tab   │
                                    └────────────────────────┘
```

## Repository layout

```
apps/
  daemon/src/
    main.ts             # entry point — loads config, starts server
    server.ts           # HTTP + hand-rolled WS, hardening, idempotency
    router.ts           # action normalization, schema, policy, dry runs
    cli.ts              # CLI entry (pair, bootstrap, doctor, command, ...)
    config.ts           # config persistence (atomic writes, mode 0o600)
    extension-api.ts    # /extension/* management API
    extension-auth.ts   # extension pairing secret lifecycle
    logger.ts           # metadata-only JSONL log
    session-store.ts    # in-memory session timeout sweep
  extension/
    manifest.json
    src/background.js   # MV3 service worker, action dispatch, network logs
    src/browser-primitives.js
    src/task-groups.js
    popup/              # toolbar popup (HTML, CSS, ES module JS)
    sidepanel/          # chrome.sidePanel surface
    icon/               # toolbar icons
packages/
  shared/src/
    types.ts            # Capability, LocalBridgeAction, errors, envelopes
    policy.ts           # permission/approval logic, default config
    schema.ts           # hand-rolled command envelope validator
    token.ts            # scrypt KDF, hash + verify
    redaction.ts        # snapshot, log, query-string redaction
    origin.ts           # parseOrigin / safe origin policy
scripts/
  build-extension.mjs   # validates manifest, scans source, zips dist
  check-source.mjs      # blocks remote URLs and forbidden references
  list-tests.mjs        # collect tests/**/*.test.ts paths
  run-tests.mjs         # node --test driver
installer/install.sh
docs/
  ARCHITECTURE.md SECURITY.md ERROR_CODES.md LOCALBRIDGE_AGENT.md
tests/
  unit/  integration/  security/
```

## Request lifecycle

1. The agent calls `localbridge command --agent <name> --json '{...}'`.
2. The CLI looks up the bearer token in the OS credential store (or falls
   back to `LOCALBRIDGE_<AGENT>_TOKEN`) and POSTs the envelope to
   `http://127.0.0.1:17321/command` with `Authorization: Bearer <token>`.
3. The daemon HTTP layer enforces local IP, header origin allowlist, body
   cap, and rate limiting. It then verifies the bearer token using the
   embedded scrypt parameters in `config.agents[name].tokenHash`.
4. `routeCommand` normalizes action aliases (`network`/`evaluate.code`),
   validates args against `packages/shared/src/schema.ts`, checks emergency
   stop, derives the required capability, and consults
   `policy.checkPermission` plus `policy.hasActiveTemporaryApproval`.
   In trusted mode, `checkPermission` still enforces emergency stop and enabled
   agents, then skips per-origin capability checks for normal commands.
   In restricted mode, origin/capability permissions remain denied by default.
5. Dry-run requests return immediately. Sensitive requests without an active
   temporary confirmation return `CONFIRMATION_REQUIRED`.
6. Otherwise the daemon forwards `{ action, args, session }` over the
   authenticated WebSocket to the extension service worker, with a 60 s
   timeout. The service worker dispatches via `dispatchAction`, runs the
   appropriate CDP commands, and replies `{ id, result }`.
7. Snapshot results are redacted; export results may be saved as artifacts
   under `~/.localbridge/artifacts/exports/` with mode `0o600`.
8. If the envelope carried `requestId`, the daemon caches the result for
   30 s so retries do not re-execute side effects.

## Configuration

`~/.localbridge/config.json` is created on first run with mode `0o600`. The
schema lives in `packages/shared/src/types.ts` (`LocalBridgeConfig`). The
file is rewritten atomically (`writeFile` to `*.tmp` then `rename`) so the
daemon can never see a partial document.

`trustedMode` defaults to `true` for new configs and for migrated configs that
do not specify the field. Users can switch modes with `localbridge trust
enable|disable|status`.

## Logging

`apps/daemon/src/logger.ts` appends sanitized JSON lines to
`~/.localbridge/logs/localbridge.jsonl`. Only safe metadata keys are
preserved (`event`, `action`, `agent`, `origin`, `code`, `status`, etc.) and
URL-shaped values have sensitive query parameters redacted.
