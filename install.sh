#!/bin/sh
# Installs MeatReviewer for Claude Code. The program is copied into the skill directory, so the install is
# self-contained. Run it from a clone (./install.sh) or straight from GitHub:
#   curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh -s -- --skill-only
# Everything runs from main() at the very end, so a download cut short never executes half a script.
set -eu

REPO_URL="${MEATREVIEW_REPO:-https://github.com/sanllier/MeatReviewer.git}"
REF="${MEATREVIEW_REF:-master}"
ONE_LINER="curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh"

usage() {
  cat <<EOF
Usage: ./install.sh [--full | --skill-only | --uninstall]
       $ONE_LINER [-s -- OPTION]

  --full        (default) the Claude Code skill plus the \`meatreview\` command in BIN_DIR.
                \`meatreview claude\` mirrors the Claude session into the browser panel.
  --skill-only  only the skill; nothing goes into BIN_DIR. There is no browser session panel.
  --uninstall   remove the skill directory and the command.

Environment: SKILL_DIR (default ~/.claude/skills/meatreview), BIN_DIR (default ~/.local/bin),
MEATREVIEW_REPO and MEATREVIEW_REF (what a piped install downloads; default $REPO_URL $REF).
Running it again installs that version and switches modes.
EOF
}

TMP=""
STAGE=""
cleanup() {
  [ -z "$STAGE" ] || rm -rf "$STAGE"
  [ -z "$TMP" ] || rm -rf "$TMP"
}

# The command is ours when it points at the installed copy, or at a clone (installs before copying existed).
remove_command() {
  if [ -L "$BIN_LINK" ]; then
    case "$(readlink "$BIN_LINK")" in
      "$CLI"|*/bin/meatreview.js) rm "$BIN_LINK"; echo "removed $BIN_LINK"; return ;;
    esac
  fi
  if [ -e "$BIN_LINK" ] || [ -L "$BIN_LINK" ]; then
    echo "left $BIN_LINK alone: it is not MeatReviewer's" >&2
  fi
}

# Where the sources come from: the clone this script sits in, or a fresh shallow clone when it was piped in.
find_sources() {
  case "$0" in
    *install.sh)
      ROOT="$(cd "$(dirname "$0")" && pwd)"
      return
      ;;
  esac
  if ! command -v git >/dev/null 2>&1; then
    echo "git is required" >&2
    exit 1
  fi
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/meatreview-src.XXXXXX")"
  echo "downloading $REPO_URL ($REF)"
  git clone --quiet --depth 1 --branch "$REF" "$REPO_URL" "$TMP/src"
  ROOT="$TMP/src"
}

main() {
  MODE=full
  for arg in "$@"; do
    case "$arg" in
      --full) MODE=full ;;
      --skill-only) MODE=skill ;;
      --uninstall) MODE=uninstall ;;
      -h|--help) usage; exit 0 ;;
      *) echo "unknown option: $arg" >&2; usage >&2; exit 2 ;;
    esac
  done

  SKILL_DIR="${SKILL_DIR:-$HOME/.claude/skills/meatreview}"
  BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
  BIN_LINK="$BIN_DIR/meatreview"
  CLI="$SKILL_DIR/bin/meatreview.js"
  MARKER=.meatreview-install

  if [ "$MODE" = uninstall ]; then
    remove_command
    if [ -L "$SKILL_DIR" ] || [ -f "$SKILL_DIR/$MARKER" ]; then
      rm -rf "$SKILL_DIR"
      echo "removed $SKILL_DIR"
    fi
    exit 0
  fi

  if ! command -v node >/dev/null 2>&1; then
    echo "node is required (>= 18)" >&2
    exit 1
  fi
  # The skill directory is replaced only when an earlier install made it (or it is a symlink from older installs).
  if [ -e "$SKILL_DIR" ] && [ ! -L "$SKILL_DIR" ] && [ ! -f "$SKILL_DIR/$MARKER" ]; then
    echo "$SKILL_DIR exists and was not made by this installer; remove it and re-run" >&2
    exit 1
  fi

  trap cleanup EXIT
  find_sources

  # Build the new copy next to the target, then swap it in, so a failed copy never leaves a half install.
  PARENT="$(dirname "$SKILL_DIR")"
  mkdir -p "$PARENT"
  STAGE="$(mktemp -d "$PARENT/.meatreview-new.XXXXXX")"
  chmod 755 "$STAGE" # mktemp makes it private (0700); an install directory is normally world-readable
  cp -R "$ROOT/skill/." "$STAGE/"
  cp -R "$ROOT/bin" "$ROOT/lib" "$ROOT/public" "$ROOT/package.json" "$STAGE/"
  chmod +x "$STAGE/bin/meatreview.js"
  VERSION="$(git -C "$ROOT" describe --always --dirty 2>/dev/null || echo unknown)"
  # Read back by `meatreview update` (same mode and directories) and `meatreview version`.
  printf 'version=%s\ninstalled=%s\nmode=%s\nbin_dir=%s\n' \
    "$VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$MODE" "$BIN_DIR" > "$STAGE/$MARKER"
  rm -rf "$SKILL_DIR"
  mv "$STAGE" "$SKILL_DIR"
  STAGE=""
  echo "skill      -> $SKILL_DIR ($VERSION)"

  if [ "$MODE" = skill ]; then
    remove_command
    echo "Skill only: Claude runs \`node $CLI\`; nothing was put into $BIN_DIR."
    echo "The browser session panel needs the full install: $ONE_LINER"
    exit 0
  fi

  mkdir -p "$BIN_DIR"
  ln -sfn "$CLI" "$BIN_LINK"
  echo "meatreview -> $BIN_LINK"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "warning: $BIN_DIR is not in PATH; add it, or the browser session panel stays off" >&2 ;;
  esac
  if ! command -v python3 >/dev/null 2>&1; then
    echo "warning: python3 not found; \`meatreview claude\` (the browser session panel) needs it" >&2
  fi
}

main "$@"
