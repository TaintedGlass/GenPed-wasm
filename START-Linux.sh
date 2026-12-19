#!/usr/bin/env bash
# Starts GenPed. Run from a terminal, or double-click START-Linux.desktop.
cd "$(dirname "$0")" || exit 1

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
