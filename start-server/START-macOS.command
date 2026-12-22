#!/bin/bash
# Double-click this file in Finder to start GenPed.
# If macOS refuses to open it the first time, right-click -> Open,
# or allow it in System Settings -> Privacy & Security.
cd "$(dirname "$0")/.." || exit 1

# A Finder launch can miss PATH entries a terminal has (nvm, asdf, user-local
# installs). If node is absent or too old, ask the user's own shell for its node.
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
  echo "  then double-click this file again."
  echo
  open "https://nodejs.org/"
  read -r -n 1 -s -p "Press any key to close this window..."
  echo
  exit 1
fi

node web/scripts/start.mjs
status=$?
if [ "$status" -ne 0 ]; then
  read -r -n 1 -s -p "Press any key to close this window..."
  echo
fi
exit "$status"
