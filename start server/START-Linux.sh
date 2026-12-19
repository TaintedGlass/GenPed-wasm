#!/usr/bin/env bash
# Starts GenPed. Run from a terminal, or double-click START-Linux.desktop.
cd "$(dirname "$0")/.." || exit 1

# A file-manager launch does not read ~/.bashrc or ~/.profile, so a Node
# installed by nvm, asdf or a user-local prefix can be missing from PATH while
# the terminal finds it. If the node on PATH is absent or too old, ask the
# user's own shell where its node is and prefer that one.
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local v major minor
  v=$(node -p 'process.versions.node' 2>/dev/null) || return 1
  major=${v%%.*}
  minor=${v#*.}
  minor=${minor%%.*}
  case "$major.$minor" in
    *[!0-9.]* | .* | *.) return 1 ;;
  esac
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 12 ]; }
}
if ! node_ok && [ -n "$SHELL" ] && [ -x "$SHELL" ]; then
  resolved=$("$SHELL" -ic 'command -v node' 2>/dev/null | tail -n 1)
  case "$resolved" in
    /*)
      if [ -x "$resolved" ]; then
        PATH="$(dirname "$resolved"):$PATH"
        export PATH
      fi
      ;;
  esac
fi

if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  Node.js is required to run GenPed, and it is not installed."
  echo
  echo "  Opening https://nodejs.org/ now. Install the LTS version,"
  echo "  then start GenPed again."
  echo
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "https://nodejs.org/" >/dev/null 2>&1
  else
    echo "  (Open https://nodejs.org/ yourself.)"
  fi
  read -r -n 1 -s -p "Press any key to close..."
  echo
  exit 1
fi

node web/scripts/start.mjs
status=$?
if [ "$status" -ne 0 ]; then
  read -r -n 1 -s -p "Press any key to close..."
  echo
fi
exit "$status"
