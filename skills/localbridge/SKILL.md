---
name: localbridge
description: Use when controlling a local browser through LocalBridge, checking browser assistant readiness, interacting with webpages, taking browser snapshots, clicking, typing, screenshots, PDFs, uploads, network capture, or tab/session cleanup.
---

# LocalBridge

Use LocalBridge through the local CLI. It talks only to the localhost daemon and keeps the agent token out of shell examples.

## Communication

Use compact LocalBridge replies: no filler, short status updates, exact commands/results, same outcome with fewer tokens. This is built into LocalBridge instructions; do not depend on any external communication skill. Keep security approvals explicit and readable; do not compress site, permission, action, risk, denial, emergency stop, or high-risk approval details.

## Health Check

Always check readiness first:

```bash
~/.localbridge/bin/localbridge doctor --agent local-agent
```

For a compact status summary:

```bash
~/.localbridge/bin/localbridge status --agent local-agent
```

To check whether normal commands can run directly:

```bash
~/.localbridge/bin/localbridge trust status
```

If the daemon is stopped, start it once and check again:

```bash
~/.localbridge/bin/localbridge start
~/.localbridge/bin/localbridge doctor
```

If `doctor` reports `action_needed` because extension pairing is open, reload the LocalBridge extension once and re-check. For emergency stop, stop and ask the user.

## One-Time Setup

When the agent credential is missing or the extension is not connected, run:

```bash
~/.localbridge/bin/localbridge bootstrap --agent local-agent
```

Bootstrap opens automatic pairing for the LocalBridge extension. Do not ask the user to paste pairing secrets. Do not print, log, or restate agent tokens.

## Commands

Use the command helper instead of direct bearer-token curl:

```bash
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"health","args":{}}'
```

For actions that do not include a page URL, include the current site origin in `args.origin` so the daemon can bind the command to the site and apply restricted-mode permissions when needed:

```bash
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"click","args":{"origin":"http://127.0.0.1:8000","selector":"#save"}}'
```

Common actions:

| Need | Action |
| --- | --- |
| Open a page | `navigate` |
| Reuse a tab | `find_tab` |
| Read page structure | `snapshot` |
| Click | `click` |
| Type text | `fill`, `key_type`, `send_keys` |
| Export | `screenshot`, `save_as_pdf` |
| Files | `upload` |
| Network | `network start`, `network list`, `network detail`, `network stop` |
| Cleanup | `close_tab`, `close_session` |

Add `"session":"task-name"` to isolate work across tabs.
`network` is also accepted with `args.cmd:"start"|"stop"|"list"|"detail"` for compatibility. Prefer explicit actions in new examples.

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
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Local app task"},"session":"local-app-task"}'
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"snapshot","args":{"origin":"http://127.0.0.1:8000"},"session":"local-app-task"}'
```

Sensitive actions still return `CONFIRMATION_REQUIRED` until the user explicitly
approves a temporary confirmation. Sensitive actions include screenshots, PDFs,
uploads, scripts/evaluate, network detail, private fields, destructive clicks,
and submit clicks.

## Browser Primitives

Prefer `snapshot` before manual selectors. Snapshot returns redacted page structure with `@e refs` for interactive elements. Use those refs with `click`, `fill`, `mouse_click`, and `screenshot` instead of brittle CSS selectors:

```bash
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"click","args":{"origin":"http://127.0.0.1:8000","selector":"@e1"},"session":"task-name"}'
```

`fill` works on inputs, textareas, and contenteditable editors; send the payload as `args.text` (`args.value` is accepted for compatibility). `send_keys` accepts compact key strings such as `Enter`, `Mod+A`, `Shift+Tab`, and `ArrowLeft`; `Mod` maps to Cmd on macOS and Ctrl elsewhere. For export, prefer an element screenshot with `selector:"@e1"` or a CSS selector when a full page image is not needed. For large screenshots and PDFs, set `args.saveToFile:true` so LocalBridge returns a local artifact path instead of base64.

## Task Tab Groups

For browser tasks, always include a meaningful `session`. LocalBridge uses the session as a browser tab group identity.

```bash
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Local app task"},"session":"local-app-task"}'
```

Use `groupTitle` only for safe task metadata supplied by the user or inferred from the URL/session. Do not use page text, page titles, form values, typed values, screenshots, PDFs, cookies, auth data, tokens, or secrets as a group title. Use `newTab:true` only when the task needs another tab in the same group:

```bash
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000/help","newTab":true,"groupTitle":"Local app task"},"session":"local-app-task"}'
```

At task end, call `close_session` with the same session when cleanup is appropriate.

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
~/.localbridge/bin/localbridge review-task --agent local-agent --json '{"site":"http://127.0.0.1:8000","session":"task-name","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"fill","args":{"origin":"http://127.0.0.1:8000","selector":"#search"}}]}'
```

If `review-task` returns `approval_required`, show the returned prompt in chat. The prompt offers:

```text
1. approve for this task
2. approve and remember low-risk for this site
3. deny
```

When the user approves option 1, run:

```bash
~/.localbridge/bin/localbridge approve-task --agent local-agent --json '{"site":"http://127.0.0.1:8000","session":"task-name","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"fill","args":{"origin":"http://127.0.0.1:8000","selector":"#search"}}]}' --scope session --user-approved
```

When the user approves option 2, run the same command with `--scope remember-low-risk`. Task approval covers only low-risk `read`, `click`, and normal `type` actions. It never covers screenshots, PDFs, uploads, scripts, network details, private fields, or destructive/submit clicks.

## Batch Capture Workflow

For "capture the whole site" requests, review the bounded screenshot batch before capturing:

```bash
~/.localbridge/bin/localbridge review-capture --agent local-agent --json '{"startUrl":"http://127.0.0.1:8000","session":"capture-site","maxPages":25}'
```

If review returns `approval_required`, show the returned prompt in chat. It includes origin, session, max screenshots, duration, output directory, and screenshot privacy risk.

When the user explicitly approves, apply the scoped batch approval and run capture:

```bash
~/.localbridge/bin/localbridge approve-capture --agent local-agent --json '{"startUrl":"http://127.0.0.1:8000","session":"capture-site","maxPages":25}' --user-approved
~/.localbridge/bin/localbridge capture-site --agent local-agent --json '{"startUrl":"http://127.0.0.1:8000","session":"capture-site","maxPages":25}'
```

Captures are same-origin only, default to 5 minutes or 25 screenshots, skip sensitive URLs, and save files under `localbridge-captures/<safe-origin>/`. Command output returns file paths and `manifest.json`, not screenshot base64.

## Sensitive Command Confirmation

Use command confirmation for sensitive actions. Review the sensitive action,
show the prompt when `approval_required`, and only then apply a temporary
approval:

```bash
~/.localbridge/bin/localbridge review --agent local-agent --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}'
```

If review returns `ready`, run the command. If review returns `approval_required`, show the returned prompt to the user in chat. The prompt includes:

```text
site: <origin>
permission needed: <capability>
action: <plain-language action>
risk: <low|high>

Reply "approve" to allow, or "deny" to stop.
```

When the user replies `approve`, run the approval helper internally, then run the original command:

```bash
~/.localbridge/bin/localbridge approve --agent local-agent --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}' --user-approved
~/.localbridge/bin/localbridge command --agent local-agent --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}'
```

Never ask the user to run permission commands in the terminal for normal trusted-mode commands. Do not run `approve --user-approved` unless the user has explicitly approved in chat. If the user denies or does not answer clearly, stop.

## Safety Rules

- Enabled agents can run normal browser commands directly in trusted mode.
- Restricted mode keeps site permissions per origin and denied by default.
- Sensitive actions require explicit temporary confirmation in both modes.
- Low-risk new site permissions may be approved once in chat and remembered per origin only in restricted mode.
- Sensitive actions must be approved in chat every time; the helper creates a short temporary approval only.
- Use dry runs for click, fill, and upload when checking impact.
- Never ask LocalBridge to reveal cookies, auth headers, passwords, tokens, network bodies, screenshots, PDFs, page text, form values, or typed values unless the user explicitly requested that browser data for the current task.
- Call `close_session` at task end when you opened task-specific tabs.
