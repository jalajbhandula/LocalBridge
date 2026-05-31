# LocalBridge

[![CI](https://github.com/jalajbhandula/LocalBridge/actions/workflows/ci.yml/badge.svg)](https://github.com/jalajbhandula/LocalBridge/actions/workflows/ci.yml)

Local browser control for command-line AI agents. LocalBridge runs a Node.js
daemon on `127.0.0.1` and a Chrome-compatible MV3 extension in your browser, so
agents can control tabs without a cloud relay.

| What matters | Status |
| --- | --- |
| License | MIT |
| Runtime | Node.js 22.6+ |
| Browser | Chromium-compatible MV3 browser |
| Network | Localhost only |
| Default access | Enabled local agents trusted for normal browser commands |
| Sensitive actions | Temporary approval required |
| Telemetry | None |

## Quick Start

```bash
git clone https://github.com/jalajbhandula/LocalBridge.git
cd LocalBridge
./installer/install.sh
```

1. Load `apps/extension/` as an unpacked extension.
2. Pair your local agent:

```bash
~/.localbridge/bin/localbridge bootstrap --agent local-agent
```

3. Check readiness:

```bash
~/.localbridge/bin/localbridge doctor --agent local-agent
```

4. Open a local page:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000"},"session":"local-dev"}'
```

<details>
<summary><strong>How LocalBridge Works</strong></summary>

```mermaid
flowchart TB
  Agent["Local agent CLI"] -->|"Bearer token"| Daemon["Daemon on 127.0.0.1:17321"]
  Daemon -->|"Authenticated WebSocket"| Extension["MV3 browser extension"]
  Extension -->|"Chrome Debugger Protocol"| Browser["Browser tab"]
  Daemon --> Config["~/.localbridge/config.json\nhashed tokens + permissions"]
```

- Agents call the local CLI or localhost API.
- The daemon authenticates the agent and checks action risk.
- The extension executes approved browser actions.
- Trusted mode skips low-risk per-site approval prompts.
- Sensitive actions stop for explicit user approval.
- Logs store metadata, not page contents or token values.

</details>

<details open>
<summary><strong>Real Example: Ask An Agent To Check A Local App</strong></summary>

User request:

```text
Open my local app, inspect the page, and tell me if the dashboard loaded.
```

With trusted mode enabled, the agent checks readiness and then runs the browser
commands directly:

```bash
~/.localbridge/bin/localbridge doctor --agent local-agent

~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Dashboard check"},"session":"dashboard-check"}'

~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"snapshot","args":{"origin":"http://127.0.0.1:8000"},"session":"dashboard-check"}'
```

What happens inside LocalBridge:

1. CLI sends the command to the daemon with the agent token.
2. Daemon checks the token, trusted mode, and action risk.
3. Daemon forwards the approved command to the extension.
4. Extension controls the browser tab and returns a redacted result.
5. Agent summarizes the result without exposing hidden page data.

Cleanup when the task is done:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"close_session","args":{"origin":"http://127.0.0.1:8000"},"session":"dashboard-check"}'
```

</details>

<details>
<summary><strong>Creative Use Cases</strong></summary>

LocalBridge is useful anywhere an agent needs to see and operate the browser you
already use, while staying local.

| Use case | What an agent can do |
| --- | --- |
| Local app QA copilot | Open `localhost`, inspect the UI, click through flows, and report broken states. |
| Bug replay assistant | Reproduce a user-reported browser bug step by step in a grouped task tab. |
| Release smoke test | Navigate core routes, check visible page structure, and confirm key buttons/forms exist. |
| Screenshot runbook | Capture approved screenshots/PDFs for docs, QA notes, or before/after reviews. |
| Network detective | Start network capture, reproduce a problem, then inspect approved request metadata. |
| Form workflow tester | Fill non-sensitive test forms, press keys, submit safe flows, and verify results. |
| Design review helper | Compare responsive pages by opening routes and taking approved element screenshots. |
| Support desk helper | Walk a support script in the browser and summarize only the redacted result. |
| Agent training sandbox | Give agents real browser practice against local demo apps without cloud browser services. |

Sensitive steps still require explicit approval every time. LocalBridge is not a
way around browser permissions, user consent, or site rules.

</details>

<details open>
<summary><strong>Install Options</strong></summary>

Run the installer:

```bash
./installer/install.sh
```

Useful flags:

```bash
./installer/install.sh --help
./installer/install.sh --no-start
./installer/install.sh --no-agent
```

Installed paths:

| Path | Purpose |
| --- | --- |
| `~/.localbridge/bin/localbridge` | CLI wrapper |
| `~/.localbridge/config.json` | Hashed tokens, permissions, daemon config |
| `~/.localbridge/logs/` | Sanitized daemon logs |
| `~/.localbridge/artifacts/` | Approved screenshots/PDFs/exports |
| `~/.agents/skills/localbridge/` | Agent instructions |

</details>

<details open>
<summary><strong>Extension Setup</strong></summary>

Use source directly:

```text
apps/extension/
```

Or build a generated local package:

```bash
npm install
npm run build:extension
```

Then load:

```text
dist/localbridge-extension/
```

`dist/` is generated and should not be committed.

</details>

<details>
<summary><strong>Common Commands</strong></summary>

Check status:

```bash
~/.localbridge/bin/localbridge status --agent local-agent
~/.localbridge/bin/localbridge doctor --agent local-agent
```

Navigate:

```bash
~/.localbridge/bin/localbridge command --agent local-agent \
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000"},"session":"local-dev"}'
```

Trust mode:

```bash
~/.localbridge/bin/localbridge trust status
~/.localbridge/bin/localbridge trust enable
~/.localbridge/bin/localbridge trust disable
```

Trusted mode is enabled by default. Disable it only when you want the older
restricted mode with per-site low-risk permissions.

Restricted-mode task review:

```bash
~/.localbridge/bin/localbridge review-task --agent local-agent \
  --json '{"site":"http://127.0.0.1:8000","session":"local-dev","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"snapshot","args":{"origin":"http://127.0.0.1:8000"}}]}'

~/.localbridge/bin/localbridge approve-task --agent local-agent \
  --json '{"site":"http://127.0.0.1:8000","session":"local-dev","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"snapshot","args":{"origin":"http://127.0.0.1:8000"}}]}' \
  --scope session \
  --user-approved
```

Review a high-risk screenshot:

```bash
~/.localbridge/bin/localbridge review --agent local-agent \
  --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"local-dev"}'
```

Read logs:

```bash
~/.localbridge/bin/localbridge logs --tail 100 --json
```

</details>

<details>
<summary><strong>Safety Rules</strong></summary>

- Daemon binds only to `127.0.0.1`.
- Extension connects only to the local daemon.
- No telemetry, analytics, crash reporting, cloud calls, or auto-update pings.
- Enabled agents run normal browser commands in trusted mode by default.
- Restricted mode can require permissions scoped by origin and capability.
- Tokens and pairing secrets are shown once and stored as scrypt hashes.
- Screenshots, PDFs, uploads, JavaScript evaluation, network body detail,
  private-field typing, form submission, and destructive clicks require
  temporary approval.
- Logs and snapshots redact page text, form values, headers, bodies, binary
  payloads, tokens, and sensitive URL query parameters.

Report vulnerabilities privately. See [docs/SECURITY.md](docs/SECURITY.md).

</details>

<details>
<summary><strong>Development</strong></summary>

Fresh clone check:

```bash
npm ci
npm test
npm run build
npm run build:extension
npm run typecheck
npm run lint
```

Repository map:

```text
apps/daemon/src/       Daemon, CLI, HTTP, WebSocket
apps/extension/        MV3 extension, popup, side panel, service worker
packages/shared/src/   Policy, schema, token, origin, redaction
scripts/               Source scan, test runner, extension build
tests/                 Unit, integration, security tests
docs/                  Architecture, security, errors, agent reference
```

Contribution rules:

- Keep changes focused.
- Do not commit secrets, tokens, cookies, screenshots, PDFs, captures, or local
  browser-profile data.
- Preserve localhost-only and no-telemetry behavior.
- Add tests for policy, routing, CLI, extension, or source-scan changes.
- Read [CONTRIBUTING.md](CONTRIBUTING.md).

</details>

## Docs

| File | Purpose |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System design and trust boundaries |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model and vulnerability reporting |
| [docs/ERROR_CODES.md](docs/ERROR_CODES.md) | Stable error codes |
| [docs/LOCALBRIDGE_AGENT.md](docs/LOCALBRIDGE_AGENT.md) | Agent command guide |
| [CHANGELOG.md](CHANGELOG.md) | Release history |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guide |

## Uninstall

```bash
~/.localbridge/bin/localbridge stop
rm -rf ~/.localbridge ~/.agents/skills/localbridge
```

Remove the extension from your browser.

## License

MIT. See [LICENSE](LICENSE).
