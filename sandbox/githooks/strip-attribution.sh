#!/bin/sh
# Removes AI attribution lines (Co-authored-by: Claude ..., Generated with [Claude Code] ...) from the commit message
# file $1. Git 2.54 and later run it for commit-msg through the configuration (hook.sandbox-attribution), next to the
# repo's own hooks; for an older Git hook.sh reads it in.
if [ -n "$1" ] && [ -f "$1" ]; then
  # No sed -i (it leaves files in mapped folders) and no rename over the message: write it back in place.
  tmp="$1.attribution"
  if sed -E @ATTRIBUTION_SED@ "$1" > "$tmp"; then cat "$tmp" > "$1"; fi
  rm -f "$tmp"
fi
