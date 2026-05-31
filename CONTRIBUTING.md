# Contributing To LocalBridge

Thanks for helping improve LocalBridge. This project is security-sensitive
because it controls a real local browser session, so changes should stay small,
auditable, and easy to review.

## Before You Start

- Read [README.md](README.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and
  [docs/SECURITY.md](docs/SECURITY.md).
- Do not include secrets, tokens, browser cookies, screenshots, PDFs, local
  captures, or private browser-profile data in issues, pull requests, commits,
  tests, or logs.
- Report security vulnerabilities privately through the process in
  [docs/SECURITY.md](docs/SECURITY.md).

## Development Setup

LocalBridge targets Node.js 22.6 or newer.

```bash
npm install
npm test
npm run typecheck
npm run build:extension
```

Use `npm run build` for the standard source scan plus test suite.

## Pull Requests

Good pull requests usually do one focused thing:

- Explain the user-visible behavior or security property being changed.
- Include tests for daemon, extension, policy, CLI, or docs behavior as
  appropriate.
- Keep generated artifacts out of the diff. Do not commit `dist/`,
  `.qa-localbridge/`, `localbridge-captures/`, or `.DS_Store`.
- Preserve the local-only privacy boundary unless the change is explicitly
  about tightening it.

## Source Hygiene

`scripts/check-source.mjs` blocks unexpected remote URLs and forbidden legacy
references in scanned source and docs. Public project metadata URLs are allowed
only in public metadata and documentation files.

When adding a new file type that should be audited, update the scanner and add a
test under `tests/security/`.

## Browser Testing

For extension changes, load `apps/extension/` or the generated
`dist/localbridge-extension/` folder as an unpacked extension in a
Chromium-compatible browser. Verify pairing, permissions, emergency stop, and
the action you changed.

Do not test against a browser profile containing unrelated personal sessions
when a clean profile is sufficient.
