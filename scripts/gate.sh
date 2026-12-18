#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
PYTHONPATH=src python3 -m unittest discover -s tests -v
node --test tests/js/*.mjs
node vendor/cse-kit/bin/cse-kit.mjs check vendor/cse-kit
node vendor/cse-kit/bin/cse-kit.mjs lint src/music_lab/web
# The browser E2E needs a cached Playwright Chromium; exit 77 means none was found.
if [ "${MUSIC_LAB_SKIP_E2E:-}" = "1" ]; then
  echo "E2E: skipped (MUSIC_LAB_SKIP_E2E=1)"
else
  status=0
  node tests/e2e/test_workbench.mjs || status=$?
  if [ "$status" -eq 77 ]; then
    echo "E2E: skipped, no headless Chromium on this machine"
  elif [ "$status" -ne 0 ]; then
    exit "$status"
  fi
fi
PYTHONPATH=src python3 -m music_lab check-provenance --root . --self-test
