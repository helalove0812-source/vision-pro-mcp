#!/usr/bin/env bash
# install.sh -- convenience setup for visionpro-suite
#
# 1. Symlinks the offline repair script to ~/.claude/hooks/visionpower_repair.py
#    so you can invoke it from any directory (`python3 ~/.claude/hooks/visionpower_repair.py --auto`).
#    This is a PATH convenience only -- it does NOT register a Claude Code hook
#    (there is no "API returned 400" hook event to trigger on; rescue is manual).
#
# Does not touch the proxy, your .env, or ~/.visionpro/config.json. Safe to re-run.

set -e
cd "$(dirname "$0")"

HOOKS_DIR="$HOME/.claude/hooks"
mkdir -p "$HOOKS_DIR"

SRC="$(pwd)/repair/visionpower_repair.py"
DST="$HOOKS_DIR/visionpower_repair.py"

if [ -L "$DST" ] && [ "$(readlink "$DST")" = "$SRC" ]; then
  echo "[install.sh] symlink already correct: $DST -> $SRC"
else
  ln -sf "$SRC" "$DST"
  echo "[install.sh] linked $DST -> $SRC"
fi

echo
echo "[install.sh] Done. Offline rescue now callable as:"
echo "    python3 ~/.claude/hooks/visionpower_repair.py --scan"
echo "    python3 ~/.claude/hooks/visionpower_repair.py --auto --cwd \"\$(pwd)\""
echo
echo "[install.sh] Remember: this is MANUAL rescue. For real-time rescue, run"
echo "    cd rescue-proxy && ./start.sh"
echo "  and point Claude Code at it: export ANTHROPIC_BASE_URL=http://127.0.0.1:8787"