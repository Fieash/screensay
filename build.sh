#!/bin/sh
# Packs the extension into dist/screensay-<version>.zip for upload or sharing.
set -eu
cd "$(dirname "$0")"
VERSION=$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' manifest.json | head -1)
OUT="dist/screensay-$VERSION.zip"
rm -rf dist
mkdir -p dist
zip -r -q "$OUT" \
  manifest.json LICENSE README.md icons src vendor \
  -x '*.DS_Store' -x '*/.*'
echo "$OUT  ($(du -h "$OUT" | cut -f1))"
