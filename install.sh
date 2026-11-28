#!/bin/sh
# Installs the `meatreview` command and the Claude Code skill as symlinks into this checkout,
# so `git pull` here updates both.
set -eu

ROOT="$(cd "$(dirname "$0")" && pwd)"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
SKILL_DIR="${SKILL_DIR:-$HOME/.claude/skills/meatreview}"

if ! command -v node >/dev/null 2>&1; then
  echo "node is required (>= 18)" >&2
  exit 1
fi

chmod +x "$ROOT/bin/meatreview.js"
mkdir -p "$BIN_DIR" "$(dirname "$SKILL_DIR")"
ln -sfn "$ROOT/bin/meatreview.js" "$BIN_DIR/meatreview"

if [ -e "$SKILL_DIR" ] && [ ! -L "$SKILL_DIR" ]; then
  echo "$SKILL_DIR exists and is not a symlink; remove it and re-run" >&2
  exit 1
fi
ln -sfn "$ROOT/skill" "$SKILL_DIR"

echo "meatreview -> $BIN_DIR/meatreview"
echo "skill      -> $SKILL_DIR"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "warning: $BIN_DIR is not in PATH" >&2 ;;
esac
