# LocalBridge Security Model

## Goals

LocalBridge must be safe-by-default for two principals:

1. The user, whose browser session, cookies, and personal data must not leak to
   the network or to other applications.
2. The local agent, which holds a bearer token and must not be able to elevate
   beyond the capabilities granted for the active site and session.

The system must never:

- Bind to a non-loopback interface.
- Send telemetry, analytics, crash reports, or auto-update pings.
- Store an agent token, pairing secret, page text, form value, screenshot
  payload, network body, or auth header in plaintext logs.

## Trust Boundaries

```
┌─────────────────────┐       Bearer        ┌──────────────────────────┐
│ Local agent (CLI,   │ ──────────────────▶ │ LocalBridge daemon       │
│ SDK, scripts)       │  127.0.0.1:17321    │  (HTTP + WS, hand rolled)│
└─────────────────────┘                     └────────────┬─────────────┘
                                                          │  Pairing secret
                                                          ▼
                                            ┌──────────────────────────┐
                                            │ LocalBridge extension    │
                                            │  (MV3 service worker)    │
                                            └────────────┬─────────────┘
                                                          │  CDP
                                                          ▼
                                            ┌──────────────────────────┐
                                            │ Browser tab (Chromium)   │
                                            └──────────────────────────┘
```

The user is in scope as a benign actor; LocalBridge defends them from:

- Other local processes that try to talk to the loopback API without a token.
- Web pages that try to issue cross-origin requests against the loopback API.
- Replay or oversize attacks against the WebSocket and HTTP layers.
- Compromised pairing secrets or rotated keys.
- Sensitive URL query parameters leaking into logs and manifests.

## Assets

| Asset                        | Storage                                      | Protection                                                          |
| ---------------------------- | -------------------------------------------- | ------------------------------------------------------------------- |
| Agent bearer token           | `~/.localbridge/config.json` (scrypt hash)   | KDF: scrypt N=2¹⁵ r=8 p=1; verifier is timing-safe                  |
| Extension pairing secret     | `~/.localbridge/config.json` (scrypt hashes) | Same KDF; auto-pair window is short-lived and requires local agent activity |
| Browser session              | OS-protected user profile                    | Daemon cannot exfiltrate; CDP scoped to active tab/session          |
| Artifacts (screenshots, PDF) | `~/.localbridge/artifacts/` mode `0o600`     | Only the user can read; never written outside the artifact root     |
| Metadata logs                | `~/.localbridge/logs/localbridge.jsonl`      | Sanitized to safe metadata keys; sensitive query params redacted    |

## Network Hardening

- Daemon HTTP and WebSocket listeners bind exclusively to `127.0.0.1` and the
  request handler enforces `req.socket.remoteAddress === "127.0.0.1"`.
- `Origin` header on `/command` and `/extension/*` must be empty (CLI / extension
  fetch send no `Origin`) or match `chrome-extension://`, `moz-extension://`, or
  `safari-web-extension://`. Pages cannot CSRF the API.
- WebSocket upgrade rejects requests with `Sec-WebSocket-Version !== "13"` and
  any `Origin` that is not in the extension allowlist above.
- WebSocket frames must be masked (RFC 6455). Unmasked client frames are
  treated as a protocol violation and the socket is destroyed.
- Frame payload is capped at 1 MB; total fragmented message is capped at 4 MB;
  HTTP request body is capped at 4 MB.
- Every HTTP response carries `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`,
  `Cross-Origin-Opener-Policy: same-origin`, and `Cache-Control: no-store`.
- Authentication failures (bearer token, pairing secret) are rate limited to
  5 failures per minute per source; further attempts return `POLICY_DENIED`.

## Key Derivation

Token and secret hashes use scrypt with embedded parameters:

```
scrypt$N=32768$r=8$p=1$<base64url-salt>$<base64url-key>
```

`verifyAgentToken` and `verifyExtensionPairingSecret` parse the parameter
segment so that older `scrypt$<salt>$<key>` hashes (N=16384) continue to
verify. New hashes always use the strengthened parameters.

### Rotating Keys

```bash
~/.localbridge/bin/localbridge agents remove <name>     # revoke old agent
~/.localbridge/bin/localbridge pair --agent <name>      # mint new token
~/.localbridge/bin/localbridge extension-pair           # rotate ext secret
~/.localbridge/bin/localbridge restart                  # apply
```

## Permissions and Confirmation

- Enabled agents are trusted for normal browser commands by default
  (`trustedMode: true`). Normal commands still require a valid bearer token,
  local request origin, valid command schema, no emergency stop, and a connected
  extension.
- Restricted mode (`localbridge trust disable`) restores the older denied-by-
  default behavior where each `(origin, capability)` must be granted via the
  popup, side panel, or `localbridge permissions allow`.
- Sensitive capabilities (`upload`, `evaluate`, `export`, network detail,
  destructive/submit clicks, screenshot, PDF, fill on private fields) always
  require an explicit temporary confirmation in both modes.
- Temporary confirmations are scoped by `(origin, action, session)` and bounded
  by `maxUses` and a TTL (60 s default for single-use, 300 s for batch).
- Emergency stop blocks every command before forwarding to the extension.

## Redaction

`packages/shared/src/redaction.ts` redacts:

- Sensitive object keys: `password`, `secret`, `token`, `cookie`, headers,
  body, html, screenshot, pdf, value, text, name, description.
- Sensitive URL query keys on `url`/`origin` fields: `token`, `access_token`,
  `id_token`, `auth`, `code`, `password`, `session`, `key`, `api_key`,
  `secret`.
- Snapshot text/title fields, form values, and binary payloads.

## Vulnerability Disclosure

LocalBridge controls a real browser session, so vulnerability reports should be
handled privately first.

Use GitHub private vulnerability reporting for this repository:

```text
https://github.com/jalajbhandula/LocalBridge/security/advisories/new
```

Please include:

- The affected LocalBridge version or commit.
- Your operating system and browser.
- The smallest reproduction you can share safely.
- Whether a token, pairing secret, browser profile, or captured artifact may
  have been exposed.

Do not publish reproduction steps or exploit details in public issues,
discussions, pull requests, or social channels until a fix has shipped and
maintainers have coordinated disclosure.

Repository maintainers should enable GitHub private vulnerability reporting in
the public repository settings before announcing the project.
