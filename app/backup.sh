#!/bin/bash
# Workforce Manager nightly backup: DB + employee file tree, 14-day rotation.
set -euo pipefail
APP="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_ROOT="${BACKUPS_DIR:-$HOME/workforce-app-backups}"
STAMP=$(date +%F)
DEST="$DEST_ROOT/daily-$STAMP"
mkdir -p "$DEST"
cp "$APP/data/workforce.db" "$DEST/workforce.db"
if [ -d "$APP/employees" ]; then cp -a "$APP/employees" "$DEST/employees"; fi
cp "$APP/server.js" "$DEST/server.js" 2>/dev/null || true
# rotate: keep the 14 newest daily folders
ls -1d "$DEST_ROOT"/daily-* 2>/dev/null | sort -r | tail -n +15 | while read -r old; do rm -rf "$old"; done
echo "workforce backup done: $DEST"
