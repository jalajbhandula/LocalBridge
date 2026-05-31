# LocalBridge Changelog

All notable changes are recorded here. LocalBridge follows
Semantic Versioning.

## 0.1.0 — Comprehensive Hardening (2026-05-24)

### Added
- Hand-rolled command envelope schema validator
  (`packages/shared/src/schema.ts`) wired into `routeCommand`.
- Per-source rate limiting (5 failed authentications per minute) for both
  bearer tokens and extension pairing secrets.
- Optional `requestId` idempotency cache with a 30 s TTL on the daemon.
- HTTP command timeout (60 s default) enforced inside `routeCommand`.
- Per-tab network log cap of 500 entries (rolling window).
- New CLI commands: `agents list/enable/disable/remove <name>`,
  `logs --tail [N] --json`, `artifacts list [--json]`,
  `extension-pair --open` to explicitly request an auto-pair window.
- Extension side panel surface (`apps/extension/sidepanel/`) showing agents,
  permissions, active approvals, recent logs, and emergency stop.
- Toolbar action badge that reflects daemon state (ready / connecting /
  disconnected / emergency stop).
- `chrome.storage.onChanged` listener in popup and side panel for instant
  UI updates alongside the existing 5 s health poll.
- Onboarding card in the popup when no agent is paired and no daemon
  health is reachable.
- New documentation: `README.md`, `docs/ARCHITECTURE.md`,
  `docs/ERROR_CODES.md`, `CHANGELOG.md`. `docs/SECURITY.md` rewritten as a
  full threat model.
- Tooling: `tsconfig.json`, `eslint.config.mjs`, `.prettierrc.json`, glob-free
  `scripts/run-tests.mjs`, minimal `.github/workflows/ci.yml`.

### Changed
- Daemon WS upgrade requires `Sec-WebSocket-Version: 13` and rejects requests
  whose `Origin` header is set but is not `chrome-extension://`,
  `moz-extension://`, or `safari-web-extension://`.
- `/command` and `/extension/*` HTTP routes enforce the same Origin allowlist.
- WebSocket frames must be masked (RFC 6455). Unmasked client frames cause
  the socket to be destroyed.
- Single WebSocket frames capped at 1 MB. Total fragmented messages capped
  at 4 MB. HTTP request bodies capped at 4 MB.
- All HTTP responses now ship `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`,
  `Cross-Origin-Opener-Policy: same-origin`, and `Cache-Control: no-store`.
- Token KDF is now scrypt with `N=2¹⁵, r=8, p=1` and parameters embedded in
  the hash string (`scrypt$N=...$r=...$p=...$salt$key`). Older
  `scrypt$salt$key` hashes (N=2¹⁴) continue to verify.
- `evaluate` rejects expressions longer than 64 KB up front via the schema.
- Logger redacts sensitive URL query parameters (`token`, `access_token`,
  `id_token`, `auth`, `code`, `password`, `session`, `key`, `api_key`,
  `secret`) on `url` and `origin` fields.
- `localbridge bootstrap` only opens the auto-pair window when no extension
  pairing secret hash exists yet. Use `localbridge extension-pair --open`
  to rotate or reopen the window explicitly.
- Premium popup redesign: design-token CSS, system dark/light mode, focus
  rings, reduced-motion support, primary CTA, inline site permissions
  outside the Advanced disclosure, glanceable state pill.

### Fixed
- WebSocket command timeout no longer leaks `setTimeout` handles after the
  result resolves.

### Deferred
- A full directory split of `apps/daemon/src/cli.ts` into `cli/commands/*` and
  `cli/services/*`, and `apps/extension/src/background.js` into `actions/*` +
  `connection.js` + `popup-bridge.js`, is deferred. The existing tests pin
  source-text patterns inside both files that would need to migrate alongside
  the split. Section-comment manifests have been added to document the
  internal layout in the meantime.
