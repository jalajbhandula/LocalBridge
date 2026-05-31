# LocalBridge Error Codes

Every failed `CommandResult` returns a stable `code` so agents and tests can
react deterministically. The full union lives in
`packages/shared/src/types.ts` (`ErrorCode`).

| Code                     | Source                                    | Cause                                                             | Fix                                                                          |
| ------------------------ | ----------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `MISSING_TOKEN`          | Daemon HTTP                               | No `Authorization: Bearer ...` header on `/command`               | Pair an agent (`localbridge pair --agent <name>`) and use the CLI helper.    |
| `INVALID_TOKEN`          | Daemon HTTP / extension API               | Token or pairing secret does not match the stored hash            | Re-pair the agent or rotate the extension pairing secret.                    |
| `POLICY_DENIED`          | Daemon HTTP / router                      | Non-local source, blocked Origin, rate-limited, disabled agent, emergency policy block, or missing restricted-mode permission | Check `localbridge doctor`, enable the agent, disable emergency stop, or grant restricted-mode permission. |
| `EXTENSION_DISCONNECTED` | Router                                    | Extension service worker is not connected                         | Open or reload the LocalBridge extension; check `localbridge doctor`.        |
| `UNSUPPORTED_ACTION`     | Router / extension                        | Action name is not in the LocalBridge action set                  | Use a supported action (see `LocalBridgeAction` in `types.ts`).              |
| `INVALID_ARGS`           | Router schema / extension API             | Schema validation failed (missing field, wrong type, oversize)    | Send args matching `packages/shared/src/schema.ts`.                          |
| `CONFIRMATION_REQUIRED`  | Router / extension                        | Sensitive action without an active temporary confirmation         | Approve the sensitive confirmation in the popup or run `localbridge approve --agent ... --user-approved` after explicit user approval. |
| `EMERGENCY_STOP`         | Router                                    | Emergency stop is active                                          | Disable emergency stop in the popup or side panel.                           |
| `TIMEOUT`                | Router (60 s) / WS layer (15 s round-trip)| Extension did not respond in time                                 | Reload the extension; check the page is responsive.                          |
| `BROWSER_ERROR`          | Extension                                 | Chrome Debugger Protocol returned an error                        | Inspect the extension console; the underlying CDP error is in `error`.       |
| `REQUEST_TOO_LARGE`      | Daemon HTTP                               | Request body exceeds 4 MB                                         | Split the payload; for screenshots use `saveToFile: true`.                   |
| `SERVER_ERROR`           | Daemon HTTP                               | Unexpected internal error                                         | File a bug with `localbridge logs --tail 100 --json`.                        |
