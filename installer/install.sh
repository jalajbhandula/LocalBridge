#!/usr/bin/env bash
set -euo pipefail

ROOT="${LOCALBRIDGE_ROOT:-$HOME/.localbridge}"
BIN="$ROOT/bin"
LOGS="$ROOT/logs"
ARTIFACTS="$ROOT/artifacts"
AGENTS="$ROOT/agent-instructions"
AGENT_SKILLS_ROOT="${LOCALBRIDGE_AGENT_SKILLS_ROOT:-$HOME/.agents/skills}"
LOCALBRIDGE_SKILL="$AGENT_SKILLS_ROOT/localbridge"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NO_START=0
NO_AGENT=0

usage() {
  cat <<'USAGE'
LocalBridge installer

Usage:
  installer/install.sh [--help] [--no-start] [--no-agent]

Installs:
  ~/.localbridge/bin/localbridge
  ~/.localbridge/config.json
  ~/.localbridge/logs/
  ~/.localbridge/artifacts/
  ~/.agents/skills/localbridge/
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help)
      usage
      exit 0
      ;;
    --no-start)
      NO_START=1
      ;;
    --no-agent)
      NO_AGENT=1
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

mkdir -p "$BIN" "$LOGS" "$ARTIFACTS" "$AGENTS"
chmod 700 "$ROOT" "$BIN" "$LOGS" "$ARTIFACTS" "$AGENTS"

cat > "$BIN/localbridge" <<EOF
#!/usr/bin/env bash
set -euo pipefail
node "$REPO_ROOT/apps/daemon/src/cli.ts" "\$@"
EOF
chmod 700 "$BIN/localbridge"

"$BIN/localbridge" status >/dev/null

if [[ "$NO_AGENT" -eq 0 ]]; then
  cp "$REPO_ROOT/docs/LOCALBRIDGE_AGENT.md" "$AGENTS/LOCALBRIDGE_AGENT.md"
  chmod 600 "$AGENTS/LOCALBRIDGE_AGENT.md"
  mkdir -p "$LOCALBRIDGE_SKILL"
  chmod 700 "$AGENT_SKILLS_ROOT" "$LOCALBRIDGE_SKILL" 2>/dev/null || true
  cp "$REPO_ROOT/skills/localbridge/SKILL.md" "$LOCALBRIDGE_SKILL/SKILL.md"
  chmod 600 "$LOCALBRIDGE_SKILL/SKILL.md"
fi

if [[ "$NO_START" -eq 0 ]]; then
  if [[ -f "$ROOT/localbridge.pid" ]] && kill -0 "$(cat "$ROOT/localbridge.pid")" 2>/dev/null; then
    echo "LocalBridge daemon already running"
  else
    nohup node "$REPO_ROOT/apps/daemon/src/main.ts" >> "$LOGS/daemon.out" 2>&1 &
    echo "$!" > "$ROOT/localbridge.pid"
    chmod 600 "$ROOT/localbridge.pid"
  fi
fi

echo "Installed ~/.localbridge/bin/localbridge"
