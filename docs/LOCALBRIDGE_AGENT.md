# LocalBridge Agent Instructions

LocalBridge is a localhost-only browser control bridge for local agents.

## Communication

Use compact LocalBridge replies: no filler, short status updates, exact commands/results, same outcome with fewer tokens. This is built into LocalBridge instructions; do not depend on any external communication skill. Keep security approvals explicit and readable; do not compress site, permission, action, risk, denial, emergency stop, or high-risk approval details.

## Pairing

One-time setup for the agent:

```bash
~/.localbridge/bin/localbridge bootstrap --agent local-agent
```

Bootstrap starts the daemon, opens automatic pairing for the LocalBridge extension, and stores the agent token in the local credential store. The daemon stores only hashes. Do not ask the user to paste extension pairing secrets during normal setup.

Manual token pairing is still available when a local runtime cannot use the credential store:

```bash
~/.localbridge/bin/localbridge pair --agent local-agent
```

The manual token is shown once. Store it in the local agent runtime.

Before browser automation, check daemon, extension, and local agent credential
readiness together:

```bash
~/.localbridge/bin/localbridge doctor --agent local-agent
```

Check the active access mode when behavior is unclear:

```bash
~/.localbridge/bin/localbridge trust status
```

## GET /health

```bash
curl http://127.0.0.1:17321/health
```

## POST /command

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}}'
```

For actions without a URL, include `args.origin` so the daemon can bind the
command to the current site and apply restricted-mode permissions when needed:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"click","args":{"origin":"http://127.0.0.1:8000","selector":"#save"}}'
```

## Trusted Mode Workflow

Trusted mode is enabled by default. After `bootstrap` or `doctor` reports the
agent and extension are ready, run normal browser commands directly. Normal
commands include navigation, snapshots, tab management, ordinary clicks,
ordinary typing, and non-detail network controls.

Do not run `review-task` before every normal one-site task in trusted mode.
`review` and `review-task` still exist for restricted mode and backward
compatibility, but the normal workflow is:

```bash
~/.localbridge/bin/localbridge doctor --agent local-agent

~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Local app task"},"session":"local-app-task"}'

~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"snapshot","args":{"origin":"http://127.0.0.1:8000"},"session":"local-app-task"}'
```

Sensitive actions still return `CONFIRMATION_REQUIRED` until the user explicitly
approves a temporary confirmation. Sensitive actions include screenshots, PDFs,
uploads, scripts/evaluate, network detail, private fields, destructive clicks,
and submit clicks.

## Browser Primitives

Prefer `snapshot` before manual selectors. Snapshot returns redacted page structure
with `@e refs` for interactive elements. Use those refs with `click`, `fill`,
`mouse_click`, and `screenshot` instead of brittle CSS selectors:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"click","args":{"origin":"http://127.0.0.1:8000","selector":"@e1"},"session":"task-name"}'
```

`fill` works on inputs, textareas, and contenteditable editors; send the payload
as `args.text` (`args.value` is accepted for compatibility). `send_keys` accepts
compact key strings such as `Enter`, `Mod+A`, `Shift+Tab`, and `ArrowLeft`;
`Mod` maps to Cmd on macOS and Ctrl elsewhere. For export, prefer an
element screenshot with `selector:"@e1"` or a CSS selector when a full page image
is not needed.

For large screenshots and PDFs, set `args.saveToFile:true`. LocalBridge saves
the approved export under `~/.localbridge/artifacts/exports/` and returns the
local path, MIME type, and byte count instead of base64.

`network` is also accepted with `args.cmd:"start"|"stop"|"list"|"detail"` for
compatibility. Prefer explicit actions such as `network start` in new examples.

## Task Tab Groups

Set a meaningful `session` for every browser task. LocalBridge uses the session
to create or reuse a visible browser tab group:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Local app task"},"session":"local-app-task"}'
```

Use `groupTitle` only for safe task metadata supplied by the user or inferred
from the URL/session. Never use page text, page titles, form values, typed
values, screenshots, PDFs, cookies, auth data, tokens, or secrets in a group
title. Use `newTab:true` only when the task needs another tab in the same group:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000/help","newTab":true,"groupTitle":"Local app task"},"session":"local-app-task"}'
```

Response shape:

```json
{
  "ok": true,
  "data": {}
}
```

Errors use stable codes such as `MISSING_TOKEN`, `INVALID_TOKEN`, `POLICY_DENIED`,
`CONFIRMATION_REQUIRED`, and `EXTENSION_DISCONNECTED`.

## Restricted Mode Task Approval

Restricted mode is the legacy compatibility workflow. Use it only when
`localbridge trust status` reports `trustedMode:false` or the user explicitly
disabled trusted mode.

```bash
~/.localbridge/bin/localbridge trust disable
```

In restricted mode, review a low-risk task bundle before running commands on a
new site:

```bash
~/.localbridge/bin/localbridge review-task --agent local-agent \
  --json '{"site":"http://127.0.0.1:8000","session":"task-name","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"fill","args":{"origin":"http://127.0.0.1:8000","selector":"#search"}}]}'
```

When the review result is `ready`, run the command. When it is
`approval_required`, show the returned prompt in chat:

```text
1. approve for this task
2. approve and remember low-risk for this site
3. deny
```

After the user replies with one of those approval options, apply it internally
and then run the original commands:

```bash
~/.localbridge/bin/localbridge approve-task --agent local-agent \
  --json '{"site":"http://127.0.0.1:8000","session":"task-name","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"fill","args":{"origin":"http://127.0.0.1:8000","selector":"#search"}}]}' \
  --scope session \
  --user-approved
```

Use `--scope remember-low-risk` only when the user chooses to remember low-risk
for the site. Task approval covers only `read`, `click`, and normal `type`.
Screenshots, PDFs, uploads, scripts, network details, private fields, and
destructive/submit clicks still require separate sensitive confirmation.

## Batch Capture Workflow

For "capture the whole site" requests, review the bounded screenshot batch before
capturing:

```bash
~/.localbridge/bin/localbridge review-capture --agent local-agent \
  --json '{"startUrl":"http://127.0.0.1:8000","session":"capture-site","maxPages":25}'
```

After explicit user approval, apply the scoped approval and run the capture:

```bash
~/.localbridge/bin/localbridge approve-capture --agent local-agent \
  --json '{"startUrl":"http://127.0.0.1:8000","session":"capture-site","maxPages":25}' \
  --user-approved

~/.localbridge/bin/localbridge capture-site --agent local-agent \
  --json '{"startUrl":"http://127.0.0.1:8000","session":"capture-site","maxPages":25}'
```

Captures are same-origin only, default to 5 minutes or 25 screenshots, skip
sensitive URLs, and save files under `localbridge-captures/<safe-origin>/`.
Command output returns file paths and `manifest.json`, not screenshot base64.

## Sensitive Command Confirmation

Use command confirmation for sensitive actions. Review the sensitive action,
show the prompt when `approval_required`, and only then apply a temporary
approval:

```bash
~/.localbridge/bin/localbridge review --agent local-agent \
  --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}'
```

After the user replies `approve`, apply the temporary confirmation internally:

```bash
~/.localbridge/bin/localbridge approve --agent local-agent \
  --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}' \
  --user-approved
```

Do not run `approve --user-approved` or `approve-task --user-approved` without
an explicit chat approval. If the user denies or the answer is unclear, stop.

## Restricted Mode Permissions

Trusted mode is the default. In restricted mode, enabled agents still need
per-origin low-risk permissions:

```bash
localbridge permissions allow http://127.0.0.1:8000 read
localbridge permissions allow http://127.0.0.1:8000 click
localbridge permissions allow http://127.0.0.1:8000 type
```

Sensitive actions require explicit temporary confirmation in both modes: file
upload, private-field typing, form submission, destructive clicks, response body
detail, screenshot/PDF export, script evaluation, and permission changes.

Low-risk site permissions can be remembered per origin in restricted mode.
Sensitive confirmations are temporary and must be approved every time.

## Privacy Boundary

LocalBridge does not log page text, form values, screenshots, PDFs, cookies, auth
headers, network bodies, passwords, tokens, or typed values. Page data can still
enter a remote AI provider context if the agent requests it and forwards it.
