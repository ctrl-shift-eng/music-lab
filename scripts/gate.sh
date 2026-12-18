#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
PYTHONPATH=src python3 -m unittest discover -s tests -v
node --test tests/js/*.mjs
PYTHONPATH=src python3 -m music_lab check-provenance --root . --self-test
