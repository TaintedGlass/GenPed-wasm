#!/bin/bash
# Double-click this file in Finder to start GenPed.
# If macOS refuses to open it the first time, right-click -> Open,
# or allow it in System Settings -> Privacy & Security.
cd "$(dirname "$0")" || exit 1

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
